import { describe, expect } from "bun:test"
import { Message } from "@opencode/ai/effect"
import { DateTime, Effect } from "effect"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { ForkNoticePlugin } from "@opencode/core/plugin/fork-notice"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { it } from "../lib/effect"
import { host } from "./host"

const sessionID = Session.ID.make("ses_fork_notice_test")

/** Runs the plugin against stubbed domains; a fork or not, capturing what it persists and every wake it could cause. */
const run = Effect.fnUntraced(function* (fork: boolean) {
  const persisted = new Array<{ text: string; resume: boolean | undefined }>()
  let hook: ((input: SessionContext) => Effect.Effect<void>) | undefined
  yield* ForkNoticePlugin.Plugin.effect(
    host({
      session: {
        hook: (name, callback) => {
          if (name === "context") hook = callback as (input: SessionContext) => Effect.Effect<void>
          return Effect.succeed({ dispose: Effect.void })
        },
        get: () => Effect.succeed({ id: sessionID, ...(fork ? { fork: { sessionID: Session.ID.make("ses_parent") } } : {}) } as never),
        synthetic: (input) => {
          persisted.push({ text: input.text, resume: input.resume })
          return Effect.succeed(
            SessionInbox.Synthetic.make({
              id: SessionMessage.ID.make("msg_fork_notice_test"),
              sessionID,
              time: { created: DateTime.makeUnsafe(0) },
              type: "synthetic",
              payload: { text: input.text },
              delivery: "steer",
            }),
          )
        },
      },
    }),
  )
  if (!hook) return yield* Effect.die("fork notice did not register a context hook")
  return { persisted, hook }
})

const request = (messages: Array<Message>): SessionContext => ({
  agent: Agent.ID.make("build"),
  sessionID,
  model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") },
  system: [],
  messages,
  tools: {},
  options: {},
})

describe("fork notice", () => {
  it.effect("registering the hook starts no model work: nothing is queued until a request is built", () =>
    Effect.gen(function* () {
      const { persisted } = yield* run(true)
      expect(persisted).toEqual([])
    }),
  )

  it.effect("rides once with the first request of a fork, before the user's prompt, without waking the session", () =>
    Effect.gen(function* () {
      const { persisted, hook } = yield* run(true)
      const messages = [Message.user("Original"), Message.user("Continue")]
      yield* hook(request(messages))
      expect(messages).toHaveLength(3)
      expect(messages[2]).toEqual(Message.user("Continue"))
      expect(JSON.stringify(messages[1])).toContain("<fork-notice>")
      expect(persisted).toHaveLength(1)
      expect(persisted[0]?.resume).toBe(false)
      yield* hook(request(messages))
      expect(messages).toHaveLength(3)
      expect(persisted).toHaveLength(1)
    }),
  )

  it.effect("leaves a session that is not a fork alone", () =>
    Effect.gen(function* () {
      const { persisted, hook } = yield* run(false)
      const messages = [Message.user("Hello")]
      yield* hook(request(messages))
      expect(messages).toHaveLength(1)
      expect(persisted).toEqual([])
    }),
  )
})
