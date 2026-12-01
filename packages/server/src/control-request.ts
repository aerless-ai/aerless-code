import { HttpServerRequest } from "effect/http"
import { CLIENT_ID_HEADER, CONTROL_GENERATION_HEADER, authFor, type Identity } from "./middleware/authorization"

export type Caller = {
  readonly identity: Identity
  /** The device id from the signed token; never a caller-supplied value when the token has one. */
  readonly clientID: string | undefined
  readonly generation: number
}

export type CallerResult = { readonly type: "ok"; readonly caller: Caller } | { readonly type: "none" }

/**
 * Reads the caller from the request-scoped auth record the authorization middleware wrote. A signed token's own device
 * id is always the identity; the header is ignored for it, because the app sends one install-wide id that the token
 * cannot know. Only a local-password caller, which has no signed device id, takes its id from the header.
 */
export function callerFromRequest(request: HttpServerRequest.HttpServerRequest): CallerResult {
  const auth = authFor(request)
  if (!auth?.identity) return { type: "none" }
  const identity = auth.identity
  const header = request.headers[CLIENT_ID_HEADER]
  const parsed = Number(request.headers[CONTROL_GENERATION_HEADER])
  return {
    type: "ok",
    caller: {
      identity,
      clientID: identity.deviceId ?? (identity.local ? header : undefined),
      generation: Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0,
    },
  }
}
