export * as TodoTool from "./todo.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Clock, Effect, Schema } from "effect"
import path from "path"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { Flag } from "../../flag.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import DESCRIPTION from "../todowrite.txt"

export const name = "todowrite"

export const Info = Schema.Struct({
  content: Schema.String.annotate({ description: "Brief description of the task" }),
  status: Schema.Literals(["pending", "in_progress", "completed", "cancelled"]).annotate({
    description: "Current status of the task: pending, in_progress, completed, cancelled",
  }),
})
export type Info = typeof Info.Type

export const Input = Schema.Struct({
  todos: Schema.Array(Info).annotate({ description: "The updated todo list" }),
  goal: Schema.optional(Schema.String).annotate({
    description: "One line naming what the whole plan achieves. Send it on the first call; it is kept after that.",
  }),
})

export const Output = Schema.Struct({
  todos: Schema.Array(Info),
})
export type Output = typeof Output.Type

export const summarize = (todos: ReadonlyArray<Info>) => {
  if (todos.length === 0) return "Todos cleared"
  const count = (status: Info["status"]) => todos.filter((todo) => todo.status === status).length
  const counts = [
    `${count("completed")}/${todos.length} completed`,
    ...(["in_progress", "pending", "cancelled"] as const).flatMap((status) =>
      count(status) ? [`${count(status)} ${status.replace("_", " ")}`] : [],
    ),
  ].join(", ")
  const active = todos.filter((todo) => todo.status === "in_progress").map((todo) => JSON.stringify(todo.content))
  return `Todos updated: ${counts}${active.length ? `. In progress: ${active.join(", ")}` : ""}`
}

export const planFile = path.join(".aerless", "plan.md")

const mark = { completed: "x", cancelled: "-", pending: " ", in_progress: " " } as const

/**
 * The project plan file: the active plan on top, finished plans under "## Done". Pure so the
 * format is testable. A plan whose steps are all completed or cancelled moves under Done.
 */
export const renderPlan = (existing: string, todos: ReadonlyArray<Info>, goal: string | undefined, date: string) => {
  const at = existing.indexOf("\n## Done")
  const active = at < 0 ? existing : existing.slice(0, at)
  const done = at < 0 ? "" : existing.slice(at + "\n## Done".length).trim()
  const kept = /^Goal: (.*)$/m.exec(active)?.[1]
  const title = goal ?? kept ?? "Plan"
  const steps = todos.map((todo) => `- [${mark[todo.status]}] ${todo.content}`).join("\n")
  const finished = todos.length > 0 && todos.every((todo) => todo.status === "completed" || todo.status === "cancelled")
  const current = todos.length === 0 || finished ? "No active plan." : `Goal: ${title}\n${steps}`
  const archived = finished ? [done, `### ${date} ${title}\n${steps}`].filter(Boolean).join("\n\n") : done
  return `# Plan\n\n${current}\n${archived ? `\n## Done\n\n${archived}\n` : ""}`
}

export const Plugin = {
  id: "opencode.tool.todo",
  effect: Effect.fn("TodoTool.Plugin")(function* (ctx: Context) {
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    // Internal plugins are not re-run on config changes, so reload the tool transform instead.
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, ctx.tool.reload())
    const flags = yield* Flag.Service
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const enabled = () => flags.resolve(loaded.entries).todo.enabled

    yield* ctx.tool
      .transform((editor) => {
        if (!enabled()) return
        editor.add({
          name,
          options: { codemode: false },
          description: DESCRIPTION,
          input: Input,
          output: Output,
          execute: (input, context) =>
            permission
              .assert({
                action: name,
                resources: ["*"],
                save: ["*"],
                ...Permission.invocation(context),
              })
              .pipe(
                Effect.mapError((error) => new ToolFailure({ message: "Unable to update todos", error })),
                // The plan also lives in the project so work can resume after a restart. Best effort.
                // Only the top-level session owns it: a helper agent's small list must not overwrite it.
                Effect.tap(() =>
                  Effect.gen(function* () {
                    if ((yield* sessions.get(context.sessionID)).parentID) return
                    const file = path.join(location.project.directory, planFile)
                    const existing = (yield* fs.readFileStringSafe(file)) ?? ""
                    const date = new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10)
                    yield* fs.writeWithDirs(file, renderPlan(existing, input.todos, input.goal, date))
                  }).pipe(
                    Effect.catchCause((cause) => Effect.logWarning("failed to write plan file", { cause })),
                  ),
                ),
                Effect.as({
                  output: { todos: input.todos },
                  content: summarize(input.todos),
                  metadata: { todos: input.todos },
                }),
              ),
        })
      })
      .pipe(Effect.orDie)
  }),
}
