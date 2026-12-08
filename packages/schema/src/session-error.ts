export * as SessionError from "./session-error.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"

export interface Error extends Schema.Schema.Type<typeof Error> {}
export const Error = Schema.Struct({
  type: Schema.String,
  message: Schema.String,
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })).pipe(optional),
  response: Schema.Struct({ body: Schema.String }).pipe(optional),
  /** How long the provider asked to wait before trying again, counted from when the failure was recorded. */
  retryAfterMs: NonNegativeInt.pipe(optional),
  /** Why a gateway refused, from its `x-aerless-reason` header, e.g. a spent quota or plan allowance. */
  limitReason: Schema.String.pipe(optional),
  /** The plan lane a gateway limit applies to, from `x-aerless-lane`. */
  limitLane: Schema.String.pipe(optional),
  /** When a gateway limit resets, in epoch milliseconds, from `x-aerless-resets-at`. */
  limitResetsAt: NonNegativeInt.pipe(optional),
  /** The gateway's `error.code`, such as `plan_limit`, `key_limit`, `minor_safety` or `invalid_api_key`. */
  code: Schema.String.pipe(optional),
  /** Which plan allowance a gateway `plan_limit` names: `window`, `week` or `plan`. */
  period: Schema.String.pipe(optional),
  /** Whether the gateway charged for the refused request. */
  charged: Schema.Boolean.pipe(optional),
  /** What the gateway suggests next: `add_credit`, `wait`, `retry` or `none`. */
  action: Schema.String.pipe(optional),
}).annotate({ identifier: "Session.StructuredError" })
