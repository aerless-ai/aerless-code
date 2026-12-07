import { describe, expect } from "bun:test"
import { VerifyNudgePlugin } from "@opencode/core/plugin/verify-nudge"
import { Effect, Layer } from "effect"
import { LanguageModel, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Working on it", "work") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node, Job.node, KV.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.llmClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                LanguageModel.make({ id: "goal", provider: "test", route: OpenAIChat.route }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const model = Model.Ref.make({ id: Model.ID.make("goal"), providerID: Provider.ID.make("test") })

describe("verify nudge plugin", () => {
  it.live("reminds the model once when a turn ends with unchecked edits", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        location: { directory: AbsolutePath.make(tmp.path) },
        title: "Nudge session",
        agent: Agent.ID.make("build"),
        model,
      })
      yield* TestLLM.Test.use((llm) =>
        llm.serve((request: LLMRequest) => {
          const last = JSON.stringify(request.messages.at(-1))
          if (last.includes("You changed files after your last check")) return TestLLM.text("I did not verify.", "work")
          if (last.includes("tool-result") || last.includes("Created file")) return TestLLM.text("Done.", "work")
          return TestLLM.toolCall("call-write", "write", { path: "a.ts", content: "x" })
        }),
      )
      yield* sessions.prompt({ sessionID: session.id, text: "Make a.txt" })
      yield* sessions.wait(session.id)
      const messages = yield* sessions.messages({ sessionID: session.id, order: "asc" })
      const nudges = messages.filter(
        (message) => message.type === "synthetic" && message.metadata?.source === "verify-nudge",
      )
      expect(nudges).toHaveLength(1)
      expect(nudges[0]?.type === "synthetic" && nudges[0].text).toBe(VerifyNudgePlugin.TEXT)
    }),
  )
})
