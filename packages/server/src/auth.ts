export * as ServerAuth from "./auth"

import { Context, Layer, Option, Redacted } from "effect"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

export type Role = "controller" | "viewer"

export type DecodedCredentials = {
  readonly username: string
  readonly password: Redacted.Redacted
}

export type Info = {
  readonly password: Option.Option<string>
  readonly username: string
}

export type Session = {
  readonly role: Role
  /** Absent only for tokens issued before roles existed. */
  readonly deviceId: string | undefined
  readonly expires: number
}

export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60

export class Config extends Context.Service<Config, Info>()("@opencode/ServerAuthConfig") {
  static configLayer(input: Pick<Info, "password">) {
    return Layer.succeed(this, this.of({ ...input, username: "opencode" }))
  }

  static get layer() {
    return this.configLayer({ password: Option.none() })
  }
}

// The server has one auth config for its lifetime, and route handlers need it for token issuance and for telling the
// local password apart. Holding it here keeps those handlers free of a Config requirement that would otherwise leak
// into every embedder's layer types as an HttpRouter request.
let current: Info | undefined

export function use(config: Info) {
  current = config
}

export function info(): Info {
  return current ?? { password: Option.none(), username: "opencode" }
}

export function required(config: Info) {
  return Option.isSome(config.password) && config.password.value !== ""
}

// Session tokens issued by pairing links are accepted anywhere the password is.
export function authorized(credentials: DecodedCredentials, config: Info) {
  if (Option.isNone(config.password) || credentials.username !== config.username) return false
  const password = Redacted.value(credentials.password)
  return password === config.password.value || verifySession(password, config)
}

export function deviceId(input?: string) {
  if (input && /^[A-Za-z0-9_-]{1,64}$/.test(input)) return input
  return randomBytes(12).toString("base64url")
}

// Sessions are signed with a key derived from the server password, so rotating the password revokes every session.
// The payload is `expires.role.deviceId`; two-part tokens from older releases decode as controller sessions.
export function issueSession(
  config: Info,
  now = Date.now(),
  input: { readonly role?: Role; readonly deviceId?: string } = {},
) {
  if (Option.isNone(config.password)) return
  const expires = String(Math.floor(now / 1000) + SESSION_TTL_SECONDS)
  const payload = `${expires}.${input.role ?? "controller"}.${deviceId(input.deviceId)}`
  return `${payload}.${sign(config.password.value, payload)}`
}

export function verifySession(token: string, config: Info, now = Date.now()) {
  return sessionFromToken(token, config, now) !== undefined
}

export function sessionFromToken(token: string, config: Info, now = Date.now()): Session | undefined {
  if (Option.isNone(config.password)) return
  const parts = token.split(".")
  if (parts.length !== 2 && parts.length !== 4) return
  const expires = Number(parts[0])
  if (!Number.isSafeInteger(expires) || expires * 1000 <= now) return
  const payload = parts.slice(0, -1).join(".")
  const expected = Buffer.from(sign(config.password.value, payload))
  const actual = Buffer.from(parts[parts.length - 1]!)
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return
  if (parts.length === 2) return { role: "controller", deviceId: undefined, expires }
  const role = parts[1]
  if (role !== "controller" && role !== "viewer") return
  return { role, deviceId: parts[2], expires }
}

// Browsers share cookies across ports on the same host, so the name carries the port to keep local servers apart.
export function sessionCookieName(host: string | undefined) {
  const port = URL.parse(`http://${host ?? ""}`)?.port
  return port ? `opencode_session_${port}` : "opencode_session"
}

function sign(password: string, payload: string) {
  const key = createHmac("sha256", password).update("opencode-session-v1").digest()
  return createHmac("sha256", key).update(payload).digest("base64url")
}
