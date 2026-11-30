import type { PromptResponse } from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import { createAcpFixture, initialize, newSession } from "./subprocess"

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
