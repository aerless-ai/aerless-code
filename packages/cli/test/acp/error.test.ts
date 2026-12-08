import { describe, expect, test } from "bun:test"
import { ACPError } from "../../src/acp/error"
import { delivered, rpcError, startSession, textDelta, type Wire } from "./wire-fixture"

describe("acp errors", () => {
  test("wraps unknown defects without leaking raw details", () => {
    const requestError = ACPError.toRequestError(
      ACPError.fromUnknown(new Error("stack has sk-ant-secret and oauth refresh token")),
    )
    const serialized = JSON.stringify(requestError.toErrorResponse())

    expect(requestError.code).toBe(-32603)
    expect(requestError.message).toBe("Internal error: Internal service failure")
    expect(serialized).not.toContain("sk-ant-secret")
    expect(serialized).not.toContain("oauth refresh token")
    expect(serialized).not.toContain("stack")
  })
})

describe("acp limit failures", () => {
  test("hands the client the status, wait and gateway reset of a refused model call", () => {
    const requestError = ACPError.toRequestError(
      new ACPError.ServiceFailureError({
        safeMessage: "Free limit reached",
        service: "session",
        errorName: "provider.rate-limit",
        status: 429,
        retryAfterMs: 6_008_000,
        resetsAt: 1_796_000_000_000,
        limitReason: "free_limit",
        limitLane: "everyday",
      }),
    )

    expect(requestError.data).toEqual({
      service: "session",
      errorName: "provider.rate-limit",
      status: 429,
      retryAfterMs: 6_008_000,
      resetsAt: 1_796_000_000_000,
      limitReason: "free_limit",
      limitLane: "everyday",
    })
  })
})

describe("acp refusals", () => {
  test("keeps a refused credential's status, code and words, and the generic words with no status", () => {
    expect(
      ACPError.toRequestError(
        new ACPError.AuthRequiredError({
          safeMessage: "This API key is not valid.",
          errorName: "provider.auth",
          status: 401,
          code: "invalid_api_key",
          charged: false,
          action: "none",
        }),
      ).toErrorResponse(),
    ).toEqual({
      code: -32000,
      message: "Authentication required: This API key is not valid.",
      data: { errorName: "provider.auth", status: 401, code: "invalid_api_key", charged: false, action: "none" },
    })
    expect(ACPError.toRequestError(new ACPError.AuthRequiredError({})).toErrorResponse()).toEqual({
      code: -32000,
      message: "Authentication required: provider authentication required",
      data: {},
    })
  })
})

describe("acp error boundary over the wire", () => {
  test.each<[string, (acp: Wire) => void, string[]]>([
    ["ends", (acp) => acp.server.closeEvents(), []],
    [
      "drops its connection",
      (acp) => acp.server.dropEvents(),
      ["ACP catalog event stream failed", "ACP selection event stream failed"],
    ],
  ])(
    "reports an unavailable server when the event stream %s mid-turn and once the server stops",
    async (_, lose, logs) => {
      await using acp = await startSession({
        onPrompt: ({ sessionID, id }) => [delivered(sessionID, id), textDelta(sessionID, "msg_held", "working")],
      })
      const unavailable = {
        code: -32603,
        message: "Internal error: Aerless Code server is unavailable",
        data: { errorName: "ServerUnavailable" },
      }

      const prompt = acp.prompt(acp.sessionId, "hold")
      await acp.waitForUpdate((item) => item.update.sessionUpdate === "agent_message_chunk")
      await acp.request("session/set_mode", { sessionId: acp.sessionId, modeId: "build" })
      lose(acp)

      expect(await rpcError(prompt)).toEqual(unavailable)
      await acp.server.stop()
      expect(await rpcError(acp.request("session/list", {}))).toEqual(unavailable)
      expect(acp.logs.map((log) => String(log.message)).toSorted()).toEqual(logs)
    },
  )
})
