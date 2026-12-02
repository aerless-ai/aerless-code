import { expect } from "bun:test"
import { SystemPart } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { ProjectMemoryPlugin } from "@opencode/core/plugin/project-memory"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/core/provider"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const context = (id: string): SessionHooks["context"] => ({
  sessionID: Session.ID.make(id),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("m") }),
  system: [SystemPart.make("Agent prompt"), SystemPart.make("Initial context")],
  messages: [],
  tools: {},
  options: {},
})

it.effect("adds the same memory paragraph, byte for byte, to every session", () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const plugins = yield* Plugin.Service
    yield* ProjectMemoryPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const one = context("ses_memory_one")
    const two = context("ses_memory_two")
    yield* hooks.trigger("session", "context", one)
    yield* hooks.trigger("session", "context", two)
    expect(one.system.map((part) => part.text)).toEqual(["Agent prompt", ProjectMemoryPlugin.policy, "Initial context"])
    expect(two.system[1]!.text).toBe(one.system[1]!.text)
    expect(ProjectMemoryPlugin.policy).toContain(".aerless/memory.md")
    expect(ProjectMemoryPlugin.policy).not.toMatch(/ses_|20\d\d-\d\d-\d\d/)
  }),
)
