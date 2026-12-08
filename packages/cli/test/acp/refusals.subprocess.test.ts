import type { PromptResponse } from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import { createAcpFixture, initialize, newSession } from "./subprocess"

// Every refusal of the AERless gateway's limits contract, as the gateway sends it.
type Refusal = {
  readonly name: string
  readonly status: number
  readonly code: string
  readonly message: string
  readonly action: string
  readonly fields?: Record<string, unknown>
  readonly headers?: Record<string, string>
  /** The gateway cut the answer with this error inside a 200 stream. */
  readonly streamed?: boolean
}

const refusals: ReadonlyArray<Refusal> = [
  {
    name: "plan pool used up",
    status: 402,
    code: "plan_limit",
    message: "Your plan's tokens are used up. They refill on 1 January.",
    action: "add_credit",
    fields: { period: "plan", resets_at: "2027-01-01T00:00:00.000Z" },
    headers: { "retry-after": "86400" },
  },
  {
    name: "3-hour window",
    status: 402,
    code: "plan_limit",
    message: "You have used this 3-hour allowance. It refills at 14:00 UTC.",
    action: "add_credit",
    fields: { period: "window", resets_at: "2027-01-01T14:00:00.000Z" },
  },
  {
    name: "week",
    status: 402,
    code: "plan_limit",
    message: "You have used this week's allowance.",
    action: "add_credit",
    fields: { period: "week", resets_at: 1_798_761_600 },
  },
  {
    name: "no plan",
    status: 402,
    code: "plan_required",
    message: "This needs a plan.",
    action: "add_credit",
    fields: { resets_at: null },
  },
  {
    name: "credit cap",
    status: 402,
    code: "credit_cap_reached",
    message: "You have reached this month's credit cap.",
    action: "add_credit",
    fields: { monthly_cap: 50, spent_this_month: 50 },
  },
  {
    name: "no credit",
    status: 402,
    code: "insufficient_balance",
    message: "Out of credit.",
    action: "add_credit",
    headers: { "x-aerless-reason": "credit_exhausted" },
  },
  {
    name: "plan over and balance short",
    status: 402,
    code: "insufficient_balance",
    message: "Your plan's tokens are used up and your credit is too low for this request.",
    action: "add_credit",
    headers: { "x-aerless-reason": "lane_exhausted", "x-aerless-lane": "pro" },
  },
  {
    name: "key spend limit",
    status: 402,
    code: "key_limit",
    message: "This key has reached its spend limit. Raise it at https://app.aerless.ai/keys.",
    action: "none",
  },
  {
    name: "shared free pool used up",
    status: 429,
    code: "rate_limited",
    message: "Free use for today is used up for everyone. It comes back at midnight UTC.",
    action: "wait",
    headers: { "retry-after": "36000" },
  },
  {
    name: "free use per address",
    status: 429,
    code: "rate_limited",
    message: "Free use for today is used up on this connection.",
    action: "wait",
    headers: { "retry-after": "36000" },
  },
  {
    name: "loop pause",
    status: 429,
    code: "rate_limited",
    message: "Paused for 10 minutes: the same request kept repeating.",
    action: "wait",
    headers: { "retry-after": "600" },
  },
  {
    name: "loss limit",
    status: 429,
    code: "loss_limit",
    message: "Today's limit is reached; try again tomorrow.",
    action: "wait",
    headers: { "retry-after": "36000" },
  },
  {
    name: "free key, paid model",
    status: 403,
    code: "forbidden",
    message: "This model needs an Aerless key; free use covers the everyday models.",
    action: "none",
  },
  {
    name: "key limited to other models",
    status: 403,
    code: "forbidden",
    message: "This API key cannot use this model.",
    action: "none",
  },
  { name: "retired model", status: 403, code: "forbidden", message: "Agent AI is retired.", action: "none" },
  {
    name: "minor safety",
    status: 403,
    code: "minor_safety",
    message: "This request was blocked to keep minors safe.",
    action: "none",
  },
  {
    name: "content blocked",
    status: 403,
    code: "content_blocked",
    message: "This request breaks the content rules.",
    action: "none",
  },
  { name: "banned", status: 403, code: "account_banned", message: "This account is banned.", action: "none" },
  {
    name: "suspended",
    status: 403,
    code: "account_suspended",
    message: "This account is suspended.",
    action: "none",
  },
  {
    name: "unknown key",
    status: 401,
    code: "invalid_api_key",
    message: "This API key is not valid. Sign in again.",
    action: "none",
  },
  {
    name: "invalid request",
    status: 400,
    code: "invalid_request",
    message: "The request is missing messages.",
    action: "none",
  },
  {
    name: "output check cut (minor safety)",
    status: 200,
    code: "minor_safety",
    message: "The answer was stopped to keep minors safe.",
    action: "none",
    streamed: true,
  },
  {
    name: "output check cut (content blocked)",
    status: 200,
    code: "content_blocked",
    message: "The answer was stopped: it breaks the content rules.",
    action: "none",
    streamed: true,
  },
]

const envelope = (refusal: Refusal) =>
  JSON.stringify({
    error: {
      message: refusal.message,
      type: "aerless_error",
      param: null,
      code: refusal.code,
      charged: false,
      action: refusal.action,
      ...refusal.fields,
    },
  })

const respond = (refusal: Refusal) =>
  refusal.streamed
    ? new Response(`data: ${envelope(refusal)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    : new Response(envelope(refusal), {
        status: refusal.status,
        headers: { "content-type": "application/json", ...refusal.headers },
      })

describe("acp gateway refusals subprocess", () => {
  test("hands the client every refusal's status, code, fields and the gateway's own words", async () => {
    let current = refusals[0]!
    await using fixture = await createAcpFixture({ respond: () => respond(current) })
    const acp = fixture.spawn()
    await initialize(acp)

    const results = []
    for (const refusal of refusals) {
      current = refusal
      const session = await newSession(acp, fixture.home)
      const response = await acp.request<PromptResponse>(
        "session/prompt",
        { sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] },
        30_000,
      )
      results.push({ name: refusal.name, error: response.error })
    }

    const expected = refusals.map((refusal) => ({
      name: refusal.name,
      error: {
        // Only a 401 asks the client to sign in; every other refusal is the server's.
        code: refusal.status === 401 ? -32000 : -32603,
        message: expect.stringContaining(refusal.message),
        data: expect.objectContaining({
          status: refusal.status,
          code: refusal.code,
          charged: false,
          action: refusal.action,
          ...(typeof refusal.fields?.period === "string" ? { period: refusal.fields.period } : {}),
          ...(refusal.fields?.resets_at ? { resetsAt: expect.any(Number) } : {}),
          ...(refusal.headers?.["x-aerless-reason"] ? { limitReason: refusal.headers["x-aerless-reason"] } : {}),
        }),
      },
    }))
    expect(results).toEqual(expected)
  }, 120_000)
})
