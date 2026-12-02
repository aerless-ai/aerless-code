import { describe, expect } from "bun:test"
import { mkdtempSync } from "fs"
import { tmpdir } from "os"
import { Effect, Layer, Stream } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { AbsolutePath } from "@opencode/core/schema"
import { location } from "./fixture/location"
import fs from "fs/promises"
import path from "path"
import { Location } from "@opencode/core/location"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { TodoTool } from "@opencode/core/tool/plugin/todo"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity, toolNodeReplacements } from "./lib/tool"

const sessionID = Session.ID.make("ses_todo_tool_test")
const enabled = new ConfigExperimental.Info({ todo: true })
const todos = [
  { content: "Write tests", status: "in_progress" },
  { content: "Ship it", status: "pending" },
  { content: "Read the code", status: "completed" },
  { content: "Rewrite everything", status: "cancelled" },
] as const

const project = mkdtempSync(path.join(tmpdir(), "todo-plan-"))
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Tool.node, FSUtil.node, Location.node]), [
    ...toolNodeReplacements(),
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(location({ directory: AbsolutePath.make(project) }, { projectDirectory: AbsolutePath.make(project) })),
      ),
    ),
  ]),
)

const childID = Session.ID.make("ses_todo_child")
const sessions = Layer.succeed(Session.Service, {
  get: (id: Session.ID) => Effect.succeed({ parentID: id === childID ? sessionID : undefined }),
} as unknown as Session.Interface)

const setup = (experimental: ConfigExperimental.Info | undefined) =>
  Effect.gen(function* () {
    yield* registerToolPlugin(TodoTool.Plugin, { event: { subscribe: () => Stream.never } }).pipe(
      Effect.provide(Flag.testLayer([document(experimental)])),
      Effect.provide(permissionLayer({ assert: () => Effect.void })),
      Effect.provide(sessions),
    )
    return yield* Tool.Service
  })

const names = (registry: Tool.Interface) =>
  toolDefinitions(registry).pipe(Effect.map((definitions) => definitions.map((definition) => definition.name)))

describe("TodoTool", () => {
  it.effect("is absent unless experimental.todo is enabled", () =>
    Effect.gen(function* () {
      expect(yield* names(yield* setup(undefined))).not.toContain(TodoTool.name)
      expect(yield* names(yield* setup(new ConfigExperimental.Info({ todo: false })))).not.toContain(TodoTool.name)
    }),
  )

  it.effect("registers todowrite on the native tool list and summarizes the update", () =>
    Effect.gen(function* () {
      const registry = yield* setup(enabled)
      const definition = (yield* toolDefinitions(registry)).find((tool) => tool.name === TodoTool.name)

      expect(definition?.inputSchema).toHaveProperty("properties.todos.type", "array")
      expect(definition?.inputSchema).toHaveProperty("properties.todos.items.required", ["content", "status"])
      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-todo", name: TodoTool.name, input: { todos } },
        }),
      ).toEqual({
        status: "completed",
        output: { todos },
        content: [
          {
            type: "text",
            text: 'Todos updated: 1/4 completed, 1 in progress, 1 pending, 1 cancelled. In progress: "Write tests"',
          },
        ],
        metadata: { todos },
      })
    }),
  )
})

describe("renderPlan", () => {
  const steps = (...status: TodoTool.Info["status"][]) => status.map((s, i) => ({ content: `step ${i}`, status: s }))

  it.effect("writes the goal and checkboxes, keeps the goal on update, and archives a finished plan under Done", () =>
    Effect.gen(function* () {
      const first = TodoTool.renderPlan("", steps("in_progress", "pending"), "Ship it", "2026-12-03")
      expect(first).toBe("# Plan\n\nGoal: Ship it\n- [ ] step 0\n- [ ] step 1\n")

      const second = TodoTool.renderPlan(first, steps("completed", "in_progress"), undefined, "2026-12-03")
      expect(second).toBe("# Plan\n\nGoal: Ship it\n- [x] step 0\n- [ ] step 1\n")

      const done = TodoTool.renderPlan(second, steps("completed", "cancelled"), undefined, "2026-12-04")
      expect(done).toBe("# Plan\n\nNo active plan.\n\n## Done\n\n### 2026-12-04 Ship it\n- [x] step 0\n- [-] step 1\n")

      const next = TodoTool.renderPlan(done, steps("pending"), "Next", "2026-12-05")
      expect(next).toContain("Goal: Next\n- [ ] step 0")
      expect(next).toContain("## Done\n\n### 2026-12-04 Ship it")
      const again = TodoTool.renderPlan(next, steps("completed"), undefined, "2026-12-06")
      expect(again).toContain("### 2026-12-04 Ship it")
      expect(again).toContain("### 2026-12-06 Next")
    }),
  )

  it.effect("saves the plan to .aerless/plan.md in the project when the tool runs", () =>
    Effect.gen(function* () {
      const registry = yield* setup(enabled)
      yield* executeTool(registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-plan", name: TodoTool.name, input: { todos: steps("pending"), goal: "G" } },
      })
      const location = yield* Location.Service
      const file = path.join(location.project.directory, TodoTool.planFile)
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("# Plan\n\nGoal: G\n- [ ] step 0\n")
    }),
  )

  it.effect("a child session's todos leave the project plan unchanged", () =>
    Effect.gen(function* () {
      const registry = yield* setup(enabled)
      const file = path.join((yield* Location.Service).project.directory, TodoTool.planFile)
      const before = yield* Effect.promise(() => fs.readFile(file, "utf8"))
      yield* executeTool(registry, {
        sessionID: childID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-child", name: TodoTool.name, input: { todos: steps("pending"), goal: "Helper" } },
      })
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(before)
    }),
  )
})

function document(experimental: ConfigExperimental.Info | undefined): Entry {
  return new Document({ type: "document", info: new Info(experimental ? { experimental } : {}) })
}
