import { ServerAuth } from "../auth"
import { UnauthorizedError } from "@opencode/protocol/errors"
import { Authorization } from "@opencode/protocol/middleware/authorization"
export { Authorization } from "@opencode/protocol/middleware/authorization"
import { PTY_CONNECT_PATH, PTY_CONNECT_TICKET_QUERY } from "@opencode/protocol/groups/pty"
import { PERSISTENT_PTY_CONNECT_PATH } from "@opencode/protocol/groups/persistent-pty"
import { MCP_CLIENT_PATH } from "@opencode/protocol/groups/mcp"
import { isWebSocketUpgrade, MACHINE_LINK_PATH } from "@opencode/protocol/groups/machine"
import { PAIRING_CONNECT_PATH } from "@opencode/protocol/groups/server"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SessionControl } from "@opencode/core/session/control"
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

export type RequestAuth = {
  readonly config: ServerAuth.Info
  readonly identity: Identity | undefined
}

// Request-scoped, never module-scoped: two servers embedded in one process must not see each other's auth config.
const requestAuth = new WeakMap<HttpServerRequest.HttpServerRequest, RequestAuth>()

export function authFor(request: HttpServerRequest.HttpServerRequest): RequestAuth | undefined {
  return requestAuth.get(request)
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

// A viewer is server-wide read-only for session and conversation data: it may list and read any session's transcript,
// diff and pending requests on this server. It is never allowed credentials, settings, arbitrary files, VCS outside a
// session, or control. Matched against the route template rather than the raw path, so prefixed mounts agree. Sensitive
// routes are denied below even when they are GETs, and there is no general filesystem route at all.
const VIEWER_GET = [
  /^\/api\/info$/,
  /^\/api\/event$/,
  /^\/api\/session$/,
  /^\/api\/session\/active$/,
  /^\/api\/session\/:sessionID$/,
  /^\/api\/session\/:sessionID\/(context|diff|inbox)$/,
  /^\/api\/session\/:sessionID\/control$/,
  /^\/api\/session\/:sessionID\/control\/presence$/,
  /^\/api\/session\/:sessionID\/message$/,
  /^\/api\/session\/:sessionID\/message\/:messageID$/,
  /^\/api\/session\/:sessionID\/form(\/:formID)?$/,
  /^\/api\/session\/:sessionID\/permission(\/:requestID)?$/,
  /^\/api\/experimental\/session\/:sessionID\/(export|log)$/,
  /^\/api\/project$/,
  /^\/api\/location$/,
]

const VIEWER_SENSITIVE =
  /^\/api\/(credential|integration|plugin|mcp|config|global|pty|shell|fs)(\/|$)|^\/api\/experimental\/fs(\/|$)/

// Control changes are controller-only. A viewer never claims, heartbeats, releases or takes over: it pairs again as a
// controller when it needs to drive the session. GET /control is a read.
const CONTROL_MUTATION = /^\/api\/session\/:sessionID\/control\/(claim|heartbeat|release|takeover)$/

export function viewerAllowed(method: string, routePath: string) {
  if (VIEWER_SENSITIVE.test(routePath)) return false
  if (CONTROL_MUTATION.test(routePath)) return false
  // A viewer registers and renews its own seat; this is presence, not control.
  if (routePath === "/api/session/:sessionID/control/presence") return method === "POST"
  if (method !== "GET") return false
  return VIEWER_GET.some((pattern) => pattern.test(routePath))
}

// Non-GET session routes that need the controller lease. Session creation and the viewed marker belong to no existing
// session, and the control routes enforce their own rules.
export const CONTROL_EXEMPT: ReadonlySet<string> = new Set([
  "/api/session",
  "/api/session/:sessionID/view",
  "/api/session/:sessionID/control",
  "/api/session/:sessionID/control/claim",
  "/api/session/:sessionID/control/heartbeat",
  "/api/session/:sessionID/control/release",
  "/api/session/:sessionID/control/takeover",
  "/api/session/:sessionID/control/presence",
  "/api/experimental/session/import",
  "/api/experimental/session/:sessionID/wait",
])

export function requiresControl(method: string, routePath: string) {
  if (method === "GET") return false
  const sessionScoped = routePath.startsWith("/api/session/") || routePath.startsWith("/api/experimental/session/")
  return sessionScoped && !CONTROL_EXEMPT.has(routePath)
}

function sessionIDOf(route: { readonly params: Readonly<Record<string, string | undefined>> }) {
  return route.params.sessionID
}

export const authorizationLayer = Layer.effect(
  Authorization,
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    const control = SessionControl.make((yield* Database.Service).db, yield* Bus.Service)
    const required = ServerAuth.required(config)

    return Authorization.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const route = yield* HttpRouter.RouteContext
        const url = new URL(request.url, "http://localhost")
        // Ticketed PTY and client MCP connects (browsers cannot set headers on WebSocket upgrades) and pairing links
        // skip credential checks here; their handlers consume and validate the ticket or code. Use the
        // route selected by Effect so authorization and dispatch cannot disagree about the request path.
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

        if (!required) {
          requestAuth.set(request, { config, identity: { role: "controller", deviceId: undefined, local: true } })
          return yield* effect
        }

        const identity = yield* identityFromRequest(request, config)
        if (!identity) {
          if (challengeRequest(request))
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", WWW_AUTHENTICATE)),
            )
          return yield* new UnauthorizedError({ message: UNAUTHORIZED_MESSAGE })
        }
        requestAuth.set(request, { config, identity })

        const routePath = route.route.path
        if (identity.role === "viewer" && !viewerAllowed(request.method, routePath))
          return yield* new UnauthorizedError({ message: "This device is paired as view-only" })

        const sessionID = sessionIDOf(route)
        // `global` forms belong to no session row; they are answered by a controller without a session lease.
        if (requiresControl(request.method, routePath) && sessionID !== "global") {
          // Only the local password bypasses the lease. A two-part token predates device ids, so it cannot prove
          // ownership of a lease; it is refused rather than treated as local.
          if (!identity.local && !identity.deviceId)
            return yield* new UnauthorizedError({
              message: "This session token predates multi-device control. Pair this device again to change sessions.",
            })
          if (!identity.deviceId) return yield* effect
          const generation = Number(request.headers[CONTROL_GENERATION_HEADER])
          if (!sessionID) return yield* new UnauthorizedError({ message: "A session is required to change this" })
          yield* control.check(sessionID, identity.deviceId, Number.isSafeInteger(generation) ? generation : 0).pipe(
            Effect.catchTag(
              "SessionControl.Forbidden",
              () => new UnauthorizedError({ message: "This device does not hold control of the session" }),
            ),
            Effect.catchTag(
              "SessionControl.Stale",
              () => new UnauthorizedError({ message: "The session control generation is stale" }),
            ),
          )
        }
        return yield* effect
      }),
    )
  }),
)
