export * as ProjectMemoryPlugin from "./project-memory.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"

// Fixed text: it sits in the cached prefix, so nothing here may vary per session or request.
export const policy = [
  "# Project memory",
  "The file .aerless/memory.md in the project root is your long-term memory for this project, and it is loaded at the start of every session.",
  "When the user states a preference, corrects you, or a decision is made, save it there with the edit tool: one fact per bullet, starting with the date (YYYY-MM-DD).",
  "Keep the file tidy: merge duplicates and remove what is stale. Never store secrets such as keys, passwords or tokens.",
  "Before asking the user something you may already know, read the file.",
  "For a multi-step task, keep the todo list current: it is saved to .aerless/plan.md and an unfinished plan is loaded at the start of the next session.",
].join("\n")

export const Plugin = define({
  id: "opencode.prompt.project-memory",
  effect: Effect.fn("ProjectMemoryPlugin")(function* (ctx) {
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        event.system.splice(Math.min(1, event.system.length), 0, SystemPart.make(policy))
      }),
    )
  }),
})
