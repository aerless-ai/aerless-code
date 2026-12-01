import { expect, test } from "bun:test"
import { ServerAuth } from "@opencode/server/auth"
import { Option, Redacted } from "effect"
import { createHmac } from "node:crypto"

test("accepts only the fixed opencode username", () => {
  const config = { password: Option.some("secret"), username: "opencode" }
  expect(ServerAuth.authorized({ username: "opencode", password: Redacted.make("secret") }, config)).toBe(true)
  expect(ServerAuth.authorized({ username: "custom", password: Redacted.make("secret") }, config)).toBe(false)
})

test("session tokens expire, resist tampering, and are revoked by changing the password", () => {
  const config = { password: Option.some("secret"), username: "opencode" }
  const now = Date.now()
  const token = ServerAuth.issueSession(config, now)
  if (!token) throw new Error("Expected a session token")
  expect(ServerAuth.verifySession(token, config, now)).toBe(true)
  expect(ServerAuth.authorized({ username: "opencode", password: Redacted.make(token) }, config)).toBe(true)
  expect(ServerAuth.verifySession(token, config, now + ServerAuth.SESSION_TTL_SECONDS * 1000)).toBe(false)
  expect(ServerAuth.verifySession(`${token}x`, config, now)).toBe(false)
  const parts = token.split(".")
  expect(ServerAuth.verifySession(`${Number(parts[0]) + 1}.${parts[1]}`, config, now)).toBe(false)
  expect(ServerAuth.verifySession(token, { ...config, password: Option.some("rotated") }, now)).toBe(false)
  expect(ServerAuth.issueSession({ ...config, password: Option.none() })).toBeUndefined()
})

test("session tokens carry a role and device id, and a forged role is rejected", () => {
  const config = { password: Option.some("secret"), username: "opencode" }
  const now = Date.now()
  const viewer = ServerAuth.issueSession(config, now, { role: "viewer", deviceId: "device-1" })
  if (!viewer) throw new Error("Expected a session token")
  expect(ServerAuth.sessionFromToken(viewer, config, now)).toMatchObject({ role: "viewer", deviceId: "device-1" })
  const controller = ServerAuth.issueSession(config, now, { deviceId: "device-2" })
  expect(controller && ServerAuth.sessionFromToken(controller, config, now)?.role).toBe("controller")
  const [expires, , device, signature] = viewer.split(".")
  expect(ServerAuth.sessionFromToken(`${expires}.controller.${device}.${signature}`, config, now)).toBeUndefined()
  const legacyPayload = String(Math.floor(now / 1000) + 60)
  const key = createHmac("sha256", "secret").update("opencode-session-v1").digest()
  const legacy = `${legacyPayload}.${createHmac("sha256", key).update(legacyPayload).digest("base64url")}`
  expect(ServerAuth.sessionFromToken(legacy, config, now)).toMatchObject({ role: "controller" })
})
