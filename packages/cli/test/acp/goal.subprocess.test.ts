import type { PromptResponse } from "@agentclientprotocol/sdk"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { createAcpFixture, expectOk, initialize, newSession, toolCallStream } from "./subprocess"

const modelRequest = Schema.decodeUnknownSync(Schema.Struct({ messages: Schema.Array(Schema.Unknown) }))
const sessionUpdate = Schema.decodeUnknownSync(Schema.Struct({ update: Schema.Record(Schema.String, Schema.Unknown) }))

const windows = process.platform === "win32"
const writeFile = windows ? "Set-Content -NoNewline goal.txt done" : "printf done > goal.txt"

test("keeps a goal's prompt turn open and streams its rounds until the goal is met", async () => {
  const verdicts = [
    '{"verdict":"continue","reason":"goal.txt is not verified","next_step":"read goal.txt"}',
    '{"verdict":"done","reason":"goal.txt contains done"}',
  ]
  await using fixture = await createAcpFixture({
    respond(request) {
      const last = JSON.stringify(modelRequest(request).messages.at(-1))
      if (last.includes("reviewer for the session")) return verdicts.shift() ?? "{}"
      if (last.includes("Continue working toward the active goal")) return "second round"
      if (last.includes("Start now"))
        return toolCallStream("call_goal", "shell", { command: writeFile, description: "Write" })
      return "first round"
    },
  })
  const acp = fixture.spawn()
  await initialize(acp)
  const { sessionId } = await newSession(acp, fixture.home)
  const update = (description: string, match: (update: Record<string, unknown>) => boolean) =>
    acp
      .waitForMessage(
        (message) => message.method === "session/update" && match(sessionUpdate(message.params).update),
        description,
      )
      .then((message) => sessionUpdate(message.params).update)
  const goal = (status: string, rounds: number) =>
    update(`the ${status} goal at round ${rounds}`, (item) => {
      const meta = item.sessionUpdate === "session_info_update" ? item._meta : undefined
      const state = meta && typeof meta === "object" && "opencode/goal" in meta ? meta["opencode/goal"] : undefined
      return (
        !!state &&
        typeof state === "object" &&
        "status" in state &&
        state.status === status &&
        "rounds" in state &&
        state.rounds === rounds
      )
    })

  const response = expectOk(
    await acp.request<PromptResponse>(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: "/goal create goal.txt containing done" }] },
      40_000,
    ),
  )
  expect(response.stopReason).toBe("end_turn")

  // Everything below was streamed before the response: the turn stayed open for the whole goal.
  const armed = await goal("active", 0)
  expect(armed._meta).toMatchObject({
    "opencode/goal": { objective: "create goal.txt containing done", maxRounds: 50 },
  })
  expect(JSON.stringify(armed)).not.toContain('"boot"')
  await update("the shell call", (item) => item.toolCallId === "call_goal" && item.status === "completed")
  await update("the first round", (item) => JSON.stringify(item).includes("first round"))
  await goal("active", 1)
  await update("the second round", (item) => JSON.stringify(item).includes("second round"))
  expect((await goal("complete", 1))._meta).toMatchObject({
    "opencode/goal": { reason: "goal.txt contains done" },
  })
  expect(await Bun.file(`${fixture.home}/goal.txt`).text()).toBe("done")
}, 60_000)

test("answers /goal pause and /goal clear at once with the goal's state", async () => {
  const verdicts = ['{"verdict":"done","reason":"done"}']
  await using fixture = await createAcpFixture({
    respond: (request) =>
      JSON.stringify(modelRequest(request).messages.at(-1)).includes("reviewer for the session")
        ? (verdicts.shift() ?? "{}")
        : "working",
  })
  const acp = fixture.spawn()
  await initialize(acp)
  const { sessionId } = await newSession(acp, fixture.home)
  const prompt = (text: string) =>
    acp
      .request<PromptResponse>("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, 40_000)
      .then((response) => response)
  const goalStatus = async () => {
    const message = await acp.waitForMessage(
      (message) => message.method === "session/update" && JSON.stringify(message.params).includes("opencode/goal"),
      "a goal update",
    )
    return JSON.stringify(sessionUpdate(message.params).update._meta)
  }

  expect(expectOk(await prompt("/goal ship it")).stopReason).toBe("end_turn")
  expect(await goalStatus()).toContain('"status":"active"')
  expect(await goalStatus()).toContain('"status":"complete"')
  expect(expectOk(await prompt("/goal clear")).stopReason).toBe("end_turn")
  expect(await goalStatus()).toBe('{"opencode/goal":null}')
}, 60_000)
