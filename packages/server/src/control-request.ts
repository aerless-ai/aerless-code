import { ForbiddenError, UnauthorizedError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { ServerAuth } from "./auth"
import {
  CLIENT_ID_HEADER,
  CONTROL_GENERATION_HEADER,
  identityFromRequest,
  type Identity,
} from "./middleware/authorization"
import type { SessionControl } from "@opencode/core/session/control"

export type Caller = {
  readonly identity: Identity
  readonly clientID: string | undefined
  readonly generation: number
}

export function callerFromRequest(request: HttpServerRequest.HttpServerRequest, config: ServerAuth.Info) {
  return identityFromRequest(request, config).pipe(
    Effect.map((identity): Caller | undefined => {
      if (!identity) return
      const clientID = request.headers[CLIENT_ID_HEADER] || identity.deviceId
      const parsed = Number(request.headers[CONTROL_GENERATION_HEADER])
      return {
        identity,
        clientID,
        generation: Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0,
      }
    }),
  )
}

/**
 * Mutating session calls carry the caller's client id and the control generation it holds. The local password keeps
 * working without either, so existing CLI and TUI clients on the server's own computer are unchanged.
 */
export const requireControl = (control: SessionControl.Interface, sessionID: string) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const config = ServerAuth.info()
    // Without a password the server is open, as it always was: there is nobody to tell apart.
    if (!ServerAuth.required(config))
      return {
        identity: { role: "controller" as const, deviceId: undefined, local: true },
        clientID: undefined,
        generation: 0,
      }
    const caller = yield* callerFromRequest(request, config)
    if (!caller) return yield* new UnauthorizedError({ message: "Authentication required" })
    if (caller.identity.role === "viewer")
      return yield* new ForbiddenError({ message: "This device is paired as view-only" })
    if (!caller.clientID) {
      if (caller.identity.local) return caller
      return yield* new ForbiddenError({ message: "This device must send its client id to change a session" })
    }
    yield* control.check(sessionID, caller.clientID, caller.generation).pipe(
      Effect.catchTag("SessionControl.Forbidden", (error) => new ForbiddenError({ message: error.message })),
      Effect.catchTag("SessionControl.Stale", (error) => new ForbiddenError({ message: error.message })),
    )
    return caller
  })
