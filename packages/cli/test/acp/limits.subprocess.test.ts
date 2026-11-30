import type { PromptResponse } from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import { completion, createAcpFixture, initialize, newSession } from "./subprocess"

const limited = (retryAfter: string) =>
  new Response(JSON.stringify({ error: { message: "Too many requests on the free key." } }), {
    status: 429,
    headers: {
      "content-type": "application/json",
      "retry-after": retryAfter,
      "x-aerless-reason": "free_limit",
      "x-aerless-lane": "everyday",
      "x-aerless-resets-at": "1796000000",
    },
  })

describe("acp limit failures subprocess", () => {
  test("ends the prompt at once on a rate limit that asks for more than a minute, with its reset", async () => {
    const requests: unknown[] = []
    await using fixture = await createAcpFixture({
      respond: (request) => {
        requests.push(request)
        return limited("6008")
      },
    })
    const acp = fixture.spawn()
    await initialize(acp)
    const session = await newSession(acp, fixture.home)
    const started = Date.now()

    const response = await acp.request<PromptResponse>(
      "session/prompt",
      { sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] },
      30_000,
    )

    expect(response.error?.data).toMatchObject({
      status: 429,
      retryAfterMs: 6_008_000,
      resetsAt: 1_796_000_000_000,
      limitReason: "free_limit",
      limitLane: "everyday",
    })
    expect(Date.now() - started).toBeLessThan(10_000)
    // The turn's own call and its title: no retries.
    expect(requests.length).toBeLessThanOrEqual(2)
  }, 60_000)

  test("keeps retrying a rate limit that clears in seconds", async () => {
    let calls = 0
    await using fixture = await createAcpFixture({
      respond: () => (++calls === 1 ? limited("1") : "accepted"),
    })
    const acp = fixture.spawn()
    await initialize(acp)
    const session = await newSession(acp, fixture.home)

    const response = await acp.request<PromptResponse>(
      "session/prompt",
      { sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] },
      30_000,
    )

    expect(response.error).toBeUndefined()
    expect(calls).toBeGreaterThan(1)
  }, 60_000)
})

describe("acp gateway mode subprocess", () => {
  test("tells the client which AERless mode answered, from the gateway's x-aerless-mode header", async () => {
    await using fixture = await createAcpFixture({
      respond: () =>
        new Response(completion("done"), {
          headers: { "content-type": "text/event-stream", "x-aerless-mode": "supervisor" },
        }),
    })
    const acp = fixture.spawn()
    await initialize(acp)
    const { sessionId } = await newSession(acp, fixture.home)

    const response = await acp.request<PromptResponse>(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: "hello" }] },
      30_000,
    )
    expect(response.error).toBeUndefined()

    const message = await acp.waitForMessage((candidate) => {
      const params: unknown = candidate.params
      const update = typeof params === "object" && params !== null && "update" in params ? params.update : undefined
      const meta = typeof update === "object" && update !== null && "_meta" in update ? update._meta : undefined
      return typeof meta === "object" && meta !== null && "aerless/mode" in meta
    }, "the answering mode")
    expect(JSON.stringify(message.params)).toContain('"mode":"supervisor"')
  }, 60_000)
})

describe("acp gateway cost subprocess", () => {
  const answer = (cost: number) => {
    const chunks = [
      { choices: [{ delta: { role: "assistant", content: "done" }, finish_reason: null }], usage: null },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: null },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, cost } },
    ]
    return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream", "x-aerless-mode": "code" },
    })
  }
  const costMeta = (candidate: { params?: unknown }) => {
    const params: unknown = candidate.params
    const update = typeof params === "object" && params !== null && "update" in params ? params.update : undefined
    const meta = typeof update === "object" && update !== null && "_meta" in update ? update._meta : undefined
    return typeof meta === "object" && meta !== null && "aerless/cost" in meta
  }

  test("tells the client what the gateway charged to credit for the turn", async () => {
    await using fixture = await createAcpFixture({ respond: () => answer(0.0021) })
    const acp = fixture.spawn()
    await initialize(acp)
    const { sessionId } = await newSession(acp, fixture.home)
    const response = await acp.request<PromptResponse>(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: "hello" }] },
      30_000,
    )
    expect(response.error).toBeUndefined()
    const message = await acp.waitForMessage(costMeta, "the turn cost")
    expect(JSON.stringify(message.params)).toContain('"usd":0.0021')
  }, 60_000)
})
