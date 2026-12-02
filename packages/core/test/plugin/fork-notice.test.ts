import { describe, expect } from "bun:test"
import { Message } from "@opencode/ai/effect"
import { Effect } from "effect"
import type { SessionContext, SessionPrompt, SessionRequestMessage } from "@opencode/plugin/effect/session"
import { ForkNoticePlugin } from "@opencode/core/plugin/fork-notice"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { it } from "../lib/effect"
import { host } from "./host"

const sessionID = Session.ID.make("ses_fork_notice_test")

type Hooks = {
  prompt: (input: SessionPrompt) => Effect.Effect<void>
  context: (input: SessionContext) => Effect.Effect<void>
}

/** Runs the plugin against stubbed domains: a fork or not, with the stored messages the session already has. */
const run = Effect.fnUntraced(function* (fork: boolean, stored: Array<{ metadata?: Record<string, unknown> }> = []) {
  const hooks: Partial<Hooks> = {}
  yield* ForkNoticePlugin.Plugin.effect(
    host({
      session: {
        hook: (name, callback) => {
          if (name === "prompt" || name === "context") Object.assign(hooks, { [name]: callback })
          return Effect.succeed({ dispose: Effect.void })
        },
        get: () => Effect.succeed({ id: sessionID, ...(fork ? { fork: { sessionID: Session.ID.make("ses_parent") } } : {}) } as never),
        context: () => Effect.succeed(stored as never),
        // Anything persisted as its own message could start another turn: the plugin must never call this.
        synthetic: () => Effect.die("the fork notice must not be queued as a message"),
      },
    }),
  )
  if (!hooks.prompt || !hooks.context) return yield* Effect.die("fork notice did not register its hooks")
  return { prompt: hooks.prompt, context: hooks.context }
})

const prompt = (): SessionPrompt => ({
  sessionID,
  messageID: SessionMessage.ID.make("msg_first"),
  prompt: { text: "Continue" },
  delivery: "steer",
})

const request = (messages: Array<SessionRequestMessage>): SessionContext => ({
  agent: Agent.ID.make("build"),
  sessionID,
  model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") },
  system: [],
  messages,
  tools: {},
  options: {},
})

const marked = (text: string): SessionRequestMessage => ({ ...Message.user(text), metadata: { forkNotice: sessionID } })

describe("fork notice", () => {
  it.effect("marks a fork's first prompt, and no later one", () =>
    Effect.gen(function* () {
      const first = yield* run(true)
      const event = prompt()
      yield* first.prompt(event)
      expect(event.metadata).toEqual({ forkNotice: sessionID })
      const later = yield* run(true, [{ metadata: { forkNotice: sessionID } }])
      const second = prompt()
      yield* later.prompt(second)
      expect(second.metadata).toBeUndefined()
    }),
  )

  it.effect("leaves a session that is not a fork alone", () =>
    Effect.gen(function* () {
      const { prompt: onPrompt } = yield* run(false)
      const event = prompt()
      yield* onPrompt(event)
      expect(event.metadata).toBeUndefined()
    }),
  )

  it.effect("puts the notice in the marked message itself: one message count, every request, once", () =>
    Effect.gen(function* () {
      const { context } = yield* run(true)
      const messages = [Message.user("Original"), marked("Continue"), Message.user("Next")]
      yield* context(request(messages))
      yield* context(request(messages))
      expect(messages).toHaveLength(3)
      const parts = (index: number) => JSON.stringify(messages[index]?.content)
      expect(parts(0)).not.toContain("<fork-notice>")
      expect(parts(1).match(/<fork-notice>/g)).toHaveLength(1)
      expect(parts(1).indexOf("Continue")).toBeLessThan(parts(1).indexOf("<fork-notice>"))
      expect(parts(2)).not.toContain("<fork-notice>")
    }),
  )
})
