import { HttpServerRequest } from "effect/http"
import { CLIENT_ID_HEADER, CONTROL_GENERATION_HEADER, authFor, type Identity } from "./middleware/authorization"

export type Caller = {
  readonly identity: Identity
  /** The device id from the signed token; never a caller-supplied value when the token has one. */
  readonly clientID: string | undefined
  readonly generation: number
}

export type CallerResult =
  | { readonly type: "ok"; readonly caller: Caller }
  /** A header tried to name a different device than the signed token. */
  | { readonly type: "mismatch" }
  | { readonly type: "none" }

/**
 * Reads the caller from the request-scoped auth record the authorization middleware wrote. A client id header is
 * accepted only when it matches the signed device id, or when the caller is the local password, which has none.
 */
export function callerFromRequest(request: HttpServerRequest.HttpServerRequest): CallerResult {
  const auth = authFor(request)
  if (!auth?.identity) return { type: "none" }
  const identity = auth.identity
  const header = request.headers[CLIENT_ID_HEADER]
  if (header && identity.deviceId && header !== identity.deviceId) return { type: "mismatch" }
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
