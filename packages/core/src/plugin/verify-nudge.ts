export * as VerifyNudgePlugin from "./verify-nudge.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Flag } from "../flag.js"

// When a turn is about to end with file changes that no command ran after, remind the model once to check its work.
// Turn it off with `experimental.verify_nudge: false` or OPENCODE_FLAGS=all,-verify_nudge.

export const TEXT =
  "You changed files after your last check. Run the project's check (tests, typecheck or build), or say plainly that you did not verify."

const EDITS = new Set(["edit", "write", "patch"])
// Prose has no check to run; nudging after a README edit only adds a second, padded reply.
const PROSE = /\.(md|mdx|markdown|txt|rst|adoc)$/i
const MAX_SESSIONS = 500

type State = { edited: boolean; nudged: boolean }

export const Plugin = define({
  id: "aerless.verify.nudge",
  effect: Effect.fn(function* (ctx) {
    const flags = yield* Flag.Service
    const sessions = new Map<string, State>()
    const state = (sessionID: string) => {
      const found = sessions.get(sessionID)
      if (found) return found
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next().value
        if (oldest !== undefined) sessions.delete(oldest)
      }
      const created = { edited: false, nudged: false }
      sessions.set(sessionID, created)
      return created
    }

    // A new user prompt starts a new turn: only this turn's edits count.
    yield* ctx.session.hook("prompt", (event) =>
      Effect.sync(() => {
        sessions.delete(event.sessionID)
      }),
    )

    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.sync(() => {
        // Plan mode only writes plan notes.
        if (event.agent === "plan") return
        if (EDITS.has(event.tool) && event.status === "completed" && !editsProse(event.input))
          state(event.sessionID).edited = true
        // Any command counts as a check, even one that failed: the model saw its result.
        if (event.tool === "shell") state(event.sessionID).edited = false
      }),
    )

    yield* ctx.session.hook("experimental.idle", (event) =>
      Effect.gen(function* () {
        const current = sessions.get(event.sessionID)
        if (!current?.edited || current.nudged) return
        if (!(yield* flags.enabled("verify_nudge"))) return
        current.nudged = true
        yield* ctx.session.synthetic({
          sessionID: event.sessionID,
          text: TEXT,
          metadata: { source: "verify-nudge" },
        })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("verify nudge failed", { cause }))),
    )
  }),
})

function editsProse(input: unknown) {
  const path = typeof input === "object" && input !== null && "path" in input ? input.path : undefined
  return typeof path === "string" && PROSE.test(path)
}
