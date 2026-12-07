export * as ProjectMemoryPlugin from "./project-memory.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Location } from "../location.js"
import { SessionNotes } from "../session/notes.js"

// Fixed text: it sits in the cached prefix, so nothing here may vary per session or request.
export const policy = [
  "# Project memory",
  "The file .aerless/memory.md in the project root is your long-term memory for this project, and it is loaded at the start of every session.",
  "When the user states a preference, corrects you, or a decision is made, save it there with the edit tool: one fact per bullet, starting with the date (YYYY-MM-DD).",
  "Keep the file tidy: merge duplicates and remove what is stale.",
  "Before asking the user something you may already know, read the file.",
  "For a multi-step task, keep the todo list current: it is saved to .aerless/plan.md and an unfinished plan is loaded at the start of the next session.",
  "",
  "# Notes and transcript",
  "Your context can be compacted at any time; what is not in a file can be lost.",
  '- Chat notes: AERLESS Code keeps the goal, requests, decisions, files, commands and open tasks of this chat in its notes file. Add what you must not forget (decisions, next step) under "## Notes from the model" there; the rest is rewritten.',
  "- Full transcript: every message and tool output of this chat, in its transcript file.",
  "- Unsure about an earlier detail? Read the notes or grep the transcript before asking the user. After a \"compacted\" message, read the notes first.",
].join("\n")

export const Plugin = define({
  id: "opencode.prompt.project-memory",
  effect: Effect.fn("ProjectMemoryPlugin")(function* (ctx) {
    const location = yield* Location.Service
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        event.system.splice(Math.min(1, event.system.length), 0, SystemPart.make(policy))
        // The paths name this chat, so they go last and leave the shared prefix unchanged.
        const files = SessionNotes.paths(location.project.directory, event.sessionID)
        event.system.push(SystemPart.make(`This chat's notes: ${files.notes}\nThis chat's transcript: ${files.transcript}`))
      }),
    )
  }),
})
