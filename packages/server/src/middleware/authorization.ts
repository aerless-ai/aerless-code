import { ServerAuth } from "../auth"
import { UnauthorizedError } from "@opencode/protocol/errors"
import { Authorization } from "@opencode/protocol/middleware/authorization"
export { Authorization } from "@opencode/protocol/middleware/authorization"
import { PTY_CONNECT_PATH, PTY_CONNECT_TICKET_QUERY } from "@opencode/protocol/groups/pty"
import { PERSISTENT_PTY_CONNECT_PATH } from "@opencode/protocol/groups/persistent-pty"
import { MCP_CLIENT_PATH } from "@opencode/protocol/groups/mcp"
import { isWebSocketUpgrade, MACHINE_LINK_PATH } from "@opencode/protocol/groups/machine"
import { PAIRING_CONNECT_PATH } from "@opencode/protocol/groups/server"
import { Effect, Layer, Option, Redacted } from "effect"
import { Base64 } from "effect/encoding"
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

const AUTH_TOKEN_QUERY = "auth_token"
const WWW_AUTHENTICATE = 'Basic realm="Secure Area"'

export const CLIENT_ID_HEADER = "x-opencode-client-id"
export const CONTROL_GENERATION_HEADER = "x-opencode-control-generation"

export type Identity = {
  readonly role: ServerAuth.Role
  readonly deviceId: string | undefined
  /** The server password itself, rather than a pairing session token. */
  readonly local: boolean
}

function emptyCredential() {
  return { username: "", password: Redacted.make("") }
}

function decodeCredential(input: string) {
  return Effect.fromResult(Base64.decodeString(input)).pipe(
    Effect.match({
      onFailure: emptyCredential,
      onSuccess: (header) => {
        const separator = header.indexOf(":")
        if (separator === -1) return emptyCredential()
        return { username: header.slice(0, separator), password: Redacted.make(header.slice(separator + 1)) }
      },
    }),
  )
}

function credentialFromRequest(request: HttpServerRequest.HttpServerRequest) {
  const url = new URL(request.url, "http://localhost")
  const token = url.searchParams.get(AUTH_TOKEN_QUERY)
  if (token) return decodeCredential(token)
  const match = /^Basic\s+(.+)$/i.exec(request.headers.authorization ?? "")
  if (match) return decodeCredential(match[1])
  return Effect.succeed(emptyCredential())
}

const UNAUTHORIZED_MESSAGE = "Authentication required"

// Browsers show a native credentials prompt for a Basic challenge even on fetch, which would stall the web app
// before it can show its own sign-in screen. Only non-browser clients and page navigations get the challenge.
function challengeRequest(request: HttpServerRequest.HttpServerRequest) {
  const mode = request.headers["sec-fetch-mode"]
  return mode === undefined || mode === "navigate"
}

// Matches what the Authorization middleware encodes, for requests rejected before the HttpApi runs.
export function unauthorizedResponse(request: HttpServerRequest.HttpServerRequest) {
  return HttpServerResponse.jsonUnsafe(
    { _tag: "UnauthorizedError", message: UNAUTHORIZED_MESSAGE },
    { status: 401, headers: challengeRequest(request) ? { "www-authenticate": WWW_AUTHENTICATE } : undefined },
  )
}

function credentialIdentity(
  credential: { readonly username: string; readonly password: Redacted.Redacted },
  config: ServerAuth.Info,
): Identity | undefined {
  if (!ServerAuth.required(config) || credential.username !== config.username) return
  const configured = config.password
  if (Option.isNone(configured)) return
  const password = Redacted.value(credential.password)
  if (password === configured.value) return { role: "controller", deviceId: undefined, local: true }
  const session = ServerAuth.sessionFromToken(password, config)
  if (!session) return
  return { role: session.role, deviceId: session.deviceId, local: false }
}

function cookieIdentity(request: HttpServerRequest.HttpServerRequest, config: ServerAuth.Info): Identity | undefined {
  const token = request.cookies[ServerAuth.sessionCookieName(request.headers.host)]
  if (!token) return
  // Same-site pages on other ports still send this cookie, so only same-origin requests may use it.
  const origin = request.headers.origin
  if (origin !== undefined && URL.parse(origin)?.host !== request.headers.host) return
  const session = ServerAuth.sessionFromToken(token, config)
  if (!session) return
  return { role: session.role, deviceId: session.deviceId, local: false }
}

/** The caller's role and device from its Basic credential, auth token, or session cookie. */
export function identityFromRequest(
  request: HttpServerRequest.HttpServerRequest,
  config: ServerAuth.Info,
): Effect.Effect<Identity | undefined> {
  return credentialFromRequest(request).pipe(
    Effect.map((credential) => credentialIdentity(credential, config) ?? cookieIdentity(request, config)),
  )
}

export function authorizedRequest(request: HttpServerRequest.HttpServerRequest, config: ServerAuth.Info) {
  return identityFromRequest(request, config).pipe(Effect.map((identity) => identity !== undefined))
}

// Everything a viewer may read to render the conversation. Sensitive routes are denied below even when they are GETs.
const VIEWER_GET = [
  /^\/api\/info$/,
  /^\/api\/event$/,
  /^\/api\/session$/,
  /^\/api\/session\/active$/,
  /^\/api\/session\/[^/]+$/,
  /^\/api\/session\/[^/]+\/(context|diff|export|log)$/,
  /^\/api\/session\/[^/]+\/inbox$/,
  /^\/api\/session\/[^/]+\/message\/[^/]+$/,
  /^\/api\/session\/[^/]+\/form$/,
  /^\/api\/session\/[^/]+\/form\/[^/]+$/,
  /^\/api\/session\/[^/]+\/permission$/,
  /^\/api\/session\/[^/]+\/permission\/[^/]+$/,
  /^\/api\/project$/,
  /^\/api\/location$/,
  /^\/api\/vcs(\/.*)?$/,
  /^\/api\/fs\/(read|list|find)(\/.*)?$/,
]

const VIEWER_SENSITIVE =
  /^\/api\/(credential|integration|plugin|mcp|config|global|pty|shell)(\/|$)|^\/api\/(experimental\/)?fs\/(write|remove|move)(\/|$)/

// Control handshakes are how a viewer becomes the controller; the response upgrades its token to controller.
const VIEWER_CONTROL = /^\/api\/session\/[^/]+\/control(\/(claim|heartbeat|release|takeover))?$/

export function viewerAllowed(method: string, pathname: string) {
  if (VIEWER_SENSITIVE.test(pathname)) return false
  if (VIEWER_CONTROL.test(pathname)) return method === "GET" || method === "POST"
  if (method !== "GET") return false
  return VIEWER_GET.some((pattern) => pattern.test(pathname))
}

export const authorizationLayer = Layer.effect(
  Authorization,
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    ServerAuth.use(config)
    if (!ServerAuth.required(config)) return Authorization.of((effect) => effect)
    return Authorization.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const route = yield* HttpRouter.RouteContext
        // Ticketed PTY and client MCP connects (browsers cannot set headers on WebSocket upgrades) and pairing links
        // skip credential checks here; their handlers consume and validate the ticket or code. Use the
        // route selected by Effect so authorization and dispatch cannot disagree about the request path.
        const url = new URL(request.url, "http://localhost")
        if (
          ((route.route.path === PTY_CONNECT_PATH ||
            route.route.path === PERSISTENT_PTY_CONNECT_PATH ||
            route.route.path === MCP_CLIENT_PATH) &&
            !!url.searchParams.get(PTY_CONNECT_TICKET_QUERY)) ||
          route.route.path === PAIRING_CONNECT_PATH
        )
          return yield* effect
        // A machine's link takes no server password: a worker holding it could call the whole API. Only a WebSocket
        // upgrade to the route Effect selected passes here, and that is safe because the socket carries nothing until
        // the link's own handshake has proved a paired key or a valid join secret, as an SSH port does. Any other
        // request to the route is checked like the rest, and with machines off the handler answers the upgrade as an
        // unknown route.
        if (route.route.path === MACHINE_LINK_PATH && isWebSocketUpgrade(request)) return yield* effect
        const identity = yield* identityFromRequest(request, config)
        if (identity) {
          if (identity.role === "viewer" && !viewerAllowed(request.method, url.pathname))
            return yield* new UnauthorizedError({ message: "This device is paired as view-only" })
          return yield* effect
        }
        if (challengeRequest(request))
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", WWW_AUTHENTICATE)),
          )
        return yield* new UnauthorizedError({ message: UNAUTHORIZED_MESSAGE })
      }),
    )
  }),
)
