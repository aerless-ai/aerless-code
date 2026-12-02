export * as ForkNoticePlugin from "./fork-notice.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"

const notice = `<fork-notice>
This conversation is a fork of another conversation, copied up to the previous message. The original conversation keeps going on its own and may be active right now, as may other forks of it.
- Work started before the fork belongs to the original: background subagents, background shells, schedules, and follow-ups promised there. Their results and notifications go to the original, never here, and you can't continue those subagents. Don't wait for them, redo them, or report their results as yours; if it matters, check what already happened (files, git, PRs, CI).
- Files, repositories, branches and external services are shared with the original. Before changing something the original was working on (its uncommitted changes, branches, worktrees, PRs, deploys, messages), check its current state, and put work that diverges from it on a new branch or worktree.
- Otherwise work normally: new tasks need no extra checks, branches or questions.
- If it's unclear whether this fork or the original should do something, ask.
</fork-notice>`

/** Stored on a fork's first prompt (its own session id, so a fork of a fork gets its own), never as a message of its own. */
const MARK = "forkNotice"

/** The notice is appended to the first user message of the fork, in the same single request: that message keeps
 *  it for every later request, so the cached prefix holds, and nothing is queued that could start another turn. */
export const Plugin = define({
  id: "opencode.fork-notice",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        const session = yield* ctx.session.get({ sessionID: event.sessionID })
        if (!session.fork) return
        const earlier = yield* ctx.session.context({ sessionID: event.sessionID })
        if (earlier.some((message) => message.metadata?.[MARK] === event.sessionID)) return
        event.metadata = { ...event.metadata, [MARK]: event.sessionID }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to mark the fork notice", { sessionID: event.sessionID, cause }),
        ),
      ),
    )
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        event.messages.forEach((message, index) => {
          if (message.role !== "user" || message.metadata?.[MARK] !== event.sessionID) return
          if (message.content.some((part) => part.type === "text" && part.text.endsWith(notice))) return
          event.messages[index] = { ...message, content: [...message.content, { type: "text", text: `\n\n${notice}` }] }
        })
      }),
    )
  }),
})
