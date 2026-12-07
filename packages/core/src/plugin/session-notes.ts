export * as SessionNotesPlugin from "./session-notes.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Stream } from "effect"
import { Location } from "../location.js"
import { Session } from "../session.js"
import { SessionCompaction } from "../session/compaction.js"

/**
 * Keeps each chat's notes and transcript files current: after every turn, after a rewind (so the notes roll back with
 * the chat) and when a fork is made (the fork starts with a copy of the parent's model notes). Compaction refreshes them
 * itself before it summarizes. Subagent chats are left out; their parent's notes cover the work.
 */
export const Plugin = define({
  id: "opencode.session-notes",
  effect: Effect.fn("SessionNotesPlugin")(function* (ctx) {
    const compaction = yield* SessionCompaction.Service
    const location = yield* Location.Service
    const sessions = yield* Session.Service

    yield* ctx.event
      .subscribe({
        types: [
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.revert.staged",
          "session.revert.cleared",
          "session.revert.committed",
          "session.forked",
        ],
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const session = yield* sessions.get(event.data.sessionID)
            if (session.parentID || session.projectID !== location.project.id) return
            yield* compaction.refreshNotes(session)
          }).pipe(Effect.catchCause(() => Effect.void)),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
})
