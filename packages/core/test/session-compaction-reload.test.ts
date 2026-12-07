import { afterAll, expect } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { LLMClient, LLMEvent, LanguageModel, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionNotes } from "@opencode/core/session/notes"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import type { Permission } from "@opencode/schema/permission"
import { DateTime, Effect, Layer, Schema, Stream } from "effect"
import { testEffect } from "./lib/effect"

// The notes and the re-read files live on disk, so the Location is a real folder.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aerless-reload-")))
fs.mkdirSync(path.join(root, "secret"))
fs.writeFileSync(path.join(root, "a.ts"), "export const a = 1\n")
fs.writeFileSync(path.join(root, ".env"), "API_KEY=do-not-load\n")
fs.writeFileSync(path.join(root, "secret", "key.txt"), "denied-secret\n")
fs.writeFileSync(path.join(root, "failed.ts"), "failed-read-content\n")
fs.writeFileSync(path.join(root, "big.txt"), "b".repeat(100_000))
Array.from({ length: 5 }, (_, index) => fs.writeFileSync(path.join(root, `part${index}.txt`), `${index}`.repeat(40_000)))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const model = LanguageModel.make({ id: "summary-model", provider: "test", route: OpenAIChat.route })
const resolved = SessionRunnerModel.resolved(model, {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 200_000, output: 32_000 },
})
const client = Layer.mock(LLMClient.Service)({
  stream: (_request: LLMRequest) =>
    Stream.make(
      LLMEvent.textDelta({ id: "summary", text: "## Goal\n- summary" }),
      LLMEvent.finish({ reason: { normalized: "stop" } }),
    ),
  generate: () => Effect.die("unused"),
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
      Location.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      llmClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make(root) })),
    ],
  ),
)

// The read tool's defaults for the files above: most allowed, .env asks, and one folder denied.
const rules: Permission.Ruleset = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "secret/*", effect: "deny" },
]

const read = (file: string, status: "completed" | "error" = "completed") => ({
  type: "tool",
  id: `call_${file}`,
  name: "read",
  state:
    status === "completed"
      ? { status, input: { path: file }, content: [{ type: "text", text: "ok" }] }
      : { status, input: { path: file }, error: { type: "tool.execution", message: "denied" } },
  time: { created: 0 },
})

const history = (files: ReadonlyArray<ReturnType<typeof read>>) => [
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text: "Look at these files",
    time: { created: DateTime.makeUnsafe(0) },
  }),
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "test" },
    content: files,
    time: { created: 0, completed: 0 },
  }),
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text: "Now summarize",
    time: { created: DateTime.makeUnsafe(0) },
  }),
]

/** Compacts `messages` by hand and returns what the model gets back beside the summary. */
const reloadAfter = (id: string, messages: ReadonlyArray<SessionMessage.Info>) =>
  Effect.gen(function* () {
    const sessionID = Session.ID.make(id)
    const db = (yield* Database.Service).db
    const location = yield* Location.Service
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: location.project.id,
        slug: id,
        directory: root,
        title: id,
        version: "test",
        permission: rules,
      })
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionMessageTable)
      .values(
        messages.map((message, index) => {
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return { id: SessionMessage.ID.make(id), session_id: sessionID, type, seq: index + 1, time_created: 0, data }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, messages.length)
    const session = yield* (yield* SessionStore.Service).get(sessionID)
    if (!session) return yield* Effect.die("session missing")
    const inputID = SessionMessage.ID.create()
    yield* (yield* Bus.Service).publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID })
    const outcome = yield* (yield* SessionCompaction.Service).compact({
      reason: "manual",
      inputID,
      context: {
        session,
        messages,
        model: resolved,
        agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
        initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
        tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
      },
    })
    expect(outcome).toEqual({ status: "completed" })
    const [stored] = yield* (yield* SessionStore.Service).context(sessionID)
    const reload = stored?.metadata?.reload
    expect(typeof reload).toBe("string")
    return {
      reload: String(reload),
      notes: fs.readFileSync(SessionNotes.paths(location.project.directory, sessionID).notes, "utf8"),
    }
  })

it.effect("re-reads only files the read tool's rules allow, and only from calls that completed", () =>
  Effect.gen(function* () {
    const result = yield* reloadAfter(
      "ses_reload_permissions",
      history([read("a.ts"), read(".env"), read("secret/key.txt"), read("failed.ts", "error")]),
    )
    expect(result.reload).toContain(`<file path="a.ts">\nexport const a = 1\n`)
    // Asking and denied files are named, never loaded.
    expect(result.reload).not.toContain("do-not-load")
    expect(result.reload).not.toContain("denied-secret")
    expect(result.reload).toMatch(/Also used recently \(read them if needed\): .*\.env/)
    // A failed or denied call touched nothing.
    expect(result.reload).not.toContain("failed.ts")
    expect(result.reload).not.toContain("failed-read-content")
    expect(result.notes).toContain("a.ts (read)")
    expect(result.notes).not.toContain("failed.ts")
  }),
)

it.effect("cuts a re-read file to 32 KB and all of them to 128 KB, saying where it cut", () =>
  Effect.gen(function* () {
    const one = yield* reloadAfter("ses_reload_big", history([read("big.txt")]))
    const big = one.reload.match(/<file path="big.txt">\n(b+)\n\[cut at (\d+) of 100000 bytes; read the file for the rest\]/)
    expect(big).not.toBeNull()
    expect(big![1].length).toBeLessThanOrEqual(32 * 1024)
    expect(Number(big![2])).toBe(big![1].length)

    const many = yield* reloadAfter(
      "ses_reload_many",
      history(Array.from({ length: 5 }, (_, index) => read(`part${index}.txt`))),
    )
    const shown = Array.from(many.reload.matchAll(/<file path="part\d.txt">\n(\d+)\n/g), (match) => match[1].length)
    expect(shown.length).toBeGreaterThan(0)
    expect(shown.every((length) => length <= 32 * 1024)).toBe(true)
    expect(shown.reduce((sum, length) => sum + length, 0)).toBeLessThanOrEqual(128 * 1024)
    expect(many.reload).toContain("[cut at")
    expect(many.reload).toContain("Also used recently")
  }),
)
