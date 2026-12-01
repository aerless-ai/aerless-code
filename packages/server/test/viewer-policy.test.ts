import { expect, test } from "bun:test"
import { Context, Effect, Option } from "effect"
import { homedir } from "node:os"
import { createHmac } from "node:crypto"
import { Bus } from "@opencode/core/bus"
import { Provider } from "@opencode/schema/provider"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { CONTROL_EXEMPT, requiresControl } from "../src/middleware/authorization"
import { ServerAuth } from "../src/auth"
import { serveRoutes } from "./fixture/routes"

const password = "secret"
const config = { password: Option.some(password), username: "opencode" }

const run = (name: string, body: () => Effect.Effect<void, unknown, unknown>) =>
  test(name, () =>
    Effect.runPromise(Effect.scoped(body() as Effect.Effect<void, unknown, import("effect").Scope.Scope>)),
  )

const basic = (token: string) => `Basic ${btoa(`opencode:${token}`)}`

// A token from before roles and device ids existed: two parts, signed with the server password.
function legacyToken(now = Date.now()) {
  const expires = String(Math.floor(now / 1000) + 3600)
  const key = createHmac("sha256", password).update("opencode-session-v1").digest()
  return `${expires}.${createHmac("sha256", key).update(expires).digest("base64url")}`
}

function caller(
  server: { fetch: (input: string | URL, init?: RequestInit) => Promise<Response> },
  token: string,
  tmp: string,
) {
  return (method: string, route: string, headers: Record<string, string> = {}, body?: unknown) => {
    const url = new URL(route, "http://opencode.local")
    if (!url.searchParams.has("location[directory]")) url.searchParams.set("location[directory]", tmp)
    return server.fetch(url, {
      method,
      headers: {
        authorization: basic(token),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
}

run("a viewer cannot read arbitrary files or take control, and a client id header cannot change its identity", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-viewer-hardening-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const viewer = ServerAuth.issueSession(config, Date.now(), { role: "viewer", deviceId: "phone" })
    const controller = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    if (!viewer || !controller) throw new Error("Expected session tokens")
    const viewerCall = caller(server, viewer, tmp.path)
    const controllerCall = caller(server, controller, tmp.path)

    const created = yield* Effect.promise(() => controllerCall("POST", "/api/session", {}, {}))
    expect(created.status).toBe(200)
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id

    // No general filesystem read for a viewer, whatever directory it names.
    for (const route of [
      "/api/fs/read/etc/passwd",
      `/api/fs/read/${encodeURIComponent(`${tmp.path}/secret.txt`)}`,
      `/api/fs/read${homedir()}/.ssh/id_rsa`,
      "/api/fs/list",
      "/api/fs/find",
    ]) {
      const url = new URL(route, "http://opencode.local")
      url.searchParams.set(
        "location[directory]",
        route.includes("passwd") ? "/" : route.includes(".ssh") ? homedir() : tmp.path,
      )
      const response = yield* Effect.promise(() => server.fetch(url, { headers: { authorization: basic(viewer) } }))
      expect({ route, status: response.status }).toEqual({ route, status: 401 })
    }

    // Every control mutation is controller-only; a viewer never gets a controller token, even when its header names a
    // controller device.
    for (const action of ["claim", "heartbeat", "release", "takeover"]) {
      const response = yield* Effect.promise(() =>
        viewerCall("POST", `/api/session/${sessionID}/control/${action}`, { "x-opencode-client-id": "laptop" }),
      )
      expect({ action, status: response.status }).toEqual({ action, status: 401 })
    }

    // A viewer loads the transcript, which is the conversation it is allowed to read.
    const transcript = yield* Effect.promise(() => viewerCall("GET", `/api/session/${sessionID}/message`))
    expect(transcript.status).toBe(200)

    // A viewer may read the conversation and its control status, and receives no token in the answer.
    const status = yield* Effect.promise(() => viewerCall("GET", `/api/session/${sessionID}/control`))
    expect(status.status).toBe(200)
    const statusBody = (yield* Effect.promise(() => status.json())) as { role: string; devices: unknown[] }
    expect(statusBody).toMatchObject({ role: "viewer" })
    // The read does not register the viewer: status never joins or demotes a device.
    expect(statusBody.devices).toEqual([])

    // Claim with the signed device. A header naming another device is ignored for a signed token, never trusted.
    const claim = yield* Effect.promise(() =>
      controllerCall("POST", `/api/session/${sessionID}/control/claim`, { "x-opencode-client-id": "laptop" }),
    )
    expect(claim.status).toBe(200)
    const lease = (yield* Effect.promise(() => claim.json())) as { generation: number; token?: string }
    expect(lease.token).toBeUndefined()

    const takeoverWithHeader = yield* Effect.promise(() =>
      controllerCall("POST", `/api/session/${sessionID}/control/takeover`, { "x-opencode-client-id": "phone" }),
    )
    expect(takeoverWithHeader.status).toBe(200)
    const afterHeader = (yield* Effect.promise(() => takeoverWithHeader.json())) as { generation: number }
    const headerPatch = yield* Effect.promise(() =>
      controllerCall(
        "PATCH",
        `/api/session/${sessionID}`,
        { "x-opencode-client-id": "phone", "x-opencode-control-generation": String(afterHeader.generation) },
        { title: "signed device" },
      ),
    )
    expect(headerPatch.status).toBe(204)

    // A valid controller token without the lease generation cannot mutate, even after another takeover.
    const patch = yield* Effect.promise(() =>
      controllerCall("PATCH", `/api/session/${sessionID}`, { "x-opencode-client-id": "laptop" }, { title: "hijack" }),
    )
    expect(patch.status).toBe(401)

    const takeover = yield* Effect.promise(() =>
      controllerCall("POST", `/api/session/${sessionID}/control/takeover`, { "x-opencode-client-id": "laptop" }),
    )
    expect(takeover.status).toBe(200)
    const next = (yield* Effect.promise(() => takeover.json())) as { generation: number }

    const stale = yield* Effect.promise(() =>
      controllerCall(
        "PATCH",
        `/api/session/${sessionID}`,
        { "x-opencode-client-id": "laptop", "x-opencode-control-generation": String(afterHeader.generation) },
        { title: "stale" },
      ),
    )
    expect(stale.status).toBe(401)
    const current = yield* Effect.promise(() =>
      controllerCall(
        "PATCH",
        `/api/session/${sessionID}`,
        { "x-opencode-client-id": "laptop", "x-opencode-control-generation": String(next.generation) },
        { title: "held" },
      ),
    )
    expect(current.status).toBe(204)
  }),
)

run("every session mutation is either control-protected or explicitly exempt", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-route-enumeration-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const openapi = yield* Effect.promise(() => server.fetch(new URL("/openapi.json", "http://opencode.local")))
    const document = (yield* Effect.promise(() => openapi.json())) as {
      paths: Record<string, Record<string, unknown>>
    }
    const normalize = (path: string) => path.replace(/\{([^}]+)\}/g, ":$1")
    const routes = Object.entries(document.paths)
      .filter(([path]) => path.startsWith("/api/session") || path.startsWith("/api/experimental/session"))
      .flatMap(([path, methods]) =>
        Object.keys(methods)
          .filter((method) => method !== "get" && method !== "parameters")
          .map((method) => ({ path: normalize(path), method: method.toUpperCase() })),
      )

    // A new non-GET session route fails this test until it is classified here.
    const expected = [
      "POST /api/session",
      "POST /api/session/:sessionID/fork",
      "POST /api/session/:sessionID/agent",
      "POST /api/session/:sessionID/model",
      "PATCH /api/session/:sessionID",
      "POST /api/session/:sessionID/move",
      "POST /api/session/:sessionID/prompt",
      "POST /api/session/:sessionID/command",
      "POST /api/experimental/session/:sessionID/skill",
      "POST /api/experimental/session/:sessionID/terminal",
      "POST /api/experimental/session/:sessionID/wait",
      "POST /api/experimental/session/import",
      "POST /api/session/:sessionID/synthetic",
      "POST /api/session/:sessionID/shell",
      "POST /api/session/:sessionID/compact",
      "POST /api/session/:sessionID/revert/stage",
      "DELETE /api/session/:sessionID/revert",
      "POST /api/session/:sessionID/revert/commit",
      "DELETE /api/session/:sessionID/inbox/:inboxID",
      "PATCH /api/session/:sessionID/inbox/:inboxID",
      "PUT /api/experimental/session/:sessionID/instructions/entries/:key",
      "DELETE /api/experimental/session/:sessionID/instructions/entries/:key",
      "POST /api/session/:sessionID/generate",
      "POST /api/session/:sessionID/interrupt",
      "POST /api/session/:sessionID/background",
      "POST /api/session/:sessionID/form",
      "POST /api/session/:sessionID/form/:formID/reply",
      "DELETE /api/session/:sessionID",
      "DELETE /api/session/:sessionID/form/:formID",
      "PUT /api/session/:sessionID/environment",
      "POST /api/session/:sessionID/view",
      "POST /api/session/:sessionID/control/claim",
      "POST /api/session/:sessionID/control/presence",
      "POST /api/session/:sessionID/control/heartbeat",
      "POST /api/session/:sessionID/control/release",
      "POST /api/session/:sessionID/control/takeover",
      "POST /api/session/:sessionID/permission",
      "POST /api/session/:sessionID/permission/:requestID/reply",
    ].sort()

    expect(routes.map((route) => `${route.method} ${route.path}`).sort()).toEqual(expected)
    for (const route of routes) {
      if (CONTROL_EXEMPT.has(route.path)) continue
      expect({ route: `${route.method} ${route.path}`, protected: requiresControl(route.method, route.path) }).toEqual({
        route: `${route.method} ${route.path}`,
        protected: true,
      })
    }
    // Every protected route is refused before its handler without a lease, whatever the body.
    const controller = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    if (!controller) throw new Error("Expected a controller token")
    const controllerCall = caller(server, controller, tmp.path)
    const created = yield* Effect.promise(() => controllerCall("POST", "/api/session", {}, {}))
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id
    for (const route of routes) {
      if (CONTROL_EXEMPT.has(route.path)) continue
      const path = route.path
        .replace(":sessionID", sessionID)
        .replace(":formID", "frm_test")
        .replace(":inboxID", "msg_test")
        .replace(":requestID", "per_test")
        .replace(":key", "test-key")
        .replace(":messageID", "msg_test")
      const response = yield* Effect.promise(() =>
        controllerCall(route.method, path, { "x-opencode-client-id": "laptop" }, {}),
      )
      expect({ route: `${route.method} ${route.path}`, status: response.status }).toEqual({
        route: `${route.method} ${route.path}`,
        status: 401,
      })
    }
  }),
)

run("concurrent claims let one controller win and the rest get a conflict", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-concurrent-claims-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const first = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    const second = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "desktop" })
    if (!first || !second) throw new Error("Expected session tokens")
    const firstCall = caller(server, first, tmp.path)
    const secondCall = caller(server, second, tmp.path)
    const created = yield* Effect.promise(() => firstCall("POST", "/api/session", {}, {}))
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id
    const [a, b] = yield* Effect.promise(() =>
      Promise.all([
        firstCall("POST", `/api/session/${sessionID}/control/claim`, { "x-opencode-client-id": "laptop" }),
        secondCall("POST", `/api/session/${sessionID}/control/claim`, { "x-opencode-client-id": "desktop" }),
      ]),
    )
    expect([a.status, b.status].sort()).toEqual([200, 409])
  }),
)

run("a pairing code yields exactly one token under concurrent redemption", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-pairing-race-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const pair = yield* Effect.promise(() =>
      server.fetch(new URL("/api/pair", "http://opencode.local"), {
        method: "POST",
        headers: { authorization: basic(password) },
      }),
    )
    expect(pair.status).toBe(200)
    const { code } = (yield* Effect.promise(() => pair.json())) as { code: string }
    const redeem = () =>
      server.fetch(new URL(`/auth/connect/${code}`, "http://opencode.local"), {
        headers: { accept: "application/json" },
      })
    const responses = yield* Effect.promise(() => Promise.all([redeem(), redeem()]))
    expect(responses.map((response) => response.status).sort()).toEqual([200, 401])
  }),
)

run("a viewer's event stream carries session events from every session and nothing else", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-viewer-events-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const viewer = ServerAuth.issueSession(config, Date.now(), { role: "viewer", deviceId: "phone" })
    const controller = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    if (!viewer || !controller) throw new Error("Expected session tokens")
    const viewerCall = caller(server, viewer, tmp.path)
    const controllerCall = caller(server, controller, tmp.path)
    const created = yield* Effect.promise(() => controllerCall("POST", "/api/session", {}, {}))
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id
    const second = yield* Effect.promise(() => controllerCall("POST", "/api/session", {}, {}))
    const otherSession = ((yield* Effect.promise(() => second.json())) as { data: { id: string } }).data.id

    const response = yield* Effect.promise(() =>
      viewerCall("GET", "/api/event", { accept: "text/event-stream" }).then((response) => {
        return response
      }),
    )
    expect(response.status).toBe(200)
    const reader = response.body?.getReader()
    if (!reader) throw new Error("Expected an event stream")
    const bus = Context.get(server.context, Bus.Service)
    yield* bus.publish(Provider.Event.Updated, {})
    yield* Effect.promise(() =>
      controllerCall("POST", `/api/session/${sessionID}/control/claim`, { "x-opencode-client-id": "laptop" }),
    )
    yield* Effect.promise(() =>
      controllerCall("POST", `/api/session/${otherSession}/control/claim`, { "x-opencode-client-id": "laptop" }),
    )

    const text = yield* Effect.promise(async () => {
      const decoder = new TextDecoder()
      let received = ""
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true }>((resolve) => setTimeout(() => resolve({ done: true }), 500)),
        ])
        if ("done" in chunk && chunk.done) break
        received += decoder.decode((chunk as { value: Uint8Array }).value, { stream: true })
        if (received.includes(otherSession)) break
      }
      await reader.cancel().catch(() => undefined)
      return received
    })

    expect(text).toContain("session.control")
    expect(text).toContain(otherSession)
    expect(text).not.toContain("provider.updated")
  }),
)

run("a paired app with its install client id lists sessions, reads the transcript and control status", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-app-pairing-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const controller = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    if (!controller) throw new Error("Expected a controller token")
    const controllerCall = caller(server, controller, tmp.path)
    const created = yield* Effect.promise(() => controllerCall("POST", "/api/session", {}, {}))
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id

    // Exactly what the app does: pair through the server, keep the token as its password, and send its own
    // install-wide client id on every call.
    const pair = yield* Effect.promise(() =>
      server.fetch(new URL("/api/pair?role=viewer", "http://opencode.local"), {
        method: "POST",
        headers: { authorization: basic(password) },
      }),
    )
    expect(pair.status).toBe(200)
    const { code } = (yield* Effect.promise(() => pair.json())) as { code: string }
    const connect = yield* Effect.promise(() =>
      server.fetch(new URL(`/auth/connect/${code}`, "http://opencode.local"), {
        headers: { accept: "application/json" },
      }),
    )
    expect(connect.status).toBe(200)
    const { token } = (yield* Effect.promise(() => connect.json())) as { token: string }
    const appCall = (method: string, route: string, body?: unknown) =>
      server.fetch(new URL(route, "http://opencode.local"), {
        method,
        headers: {
          authorization: basic(token),
          "x-opencode-client-id": "app-install-client-id",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })

    const list = yield* Effect.promise(() => appCall("GET", "/api/session"))
    expect(list.status).toBe(200)
    const messages = yield* Effect.promise(() => appCall("GET", `/api/session/${sessionID}/message`))
    expect(messages.status).toBe(200)
    expect((yield* Effect.promise(() => messages.json())) as { data: unknown[] }).toHaveProperty("data")
    const status = yield* Effect.promise(() => appCall("GET", `/api/session/${sessionID}/control`))
    expect(status.status).toBe(200)
    expect((yield* Effect.promise(() => status.json())) as { role: string }).toMatchObject({ role: "viewer" })
  }),
)

run("a legacy two-part token cannot mutate a session without the lease", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-legacy-token-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const controller = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    if (!controller) throw new Error("Expected a controller token")
    const controllerCall = caller(server, controller, tmp.path)
    const created = yield* Effect.promise(() => controllerCall("POST", "/api/session", {}, {}))
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id

    const legacy = legacyToken()
    const patch = yield* Effect.promise(() =>
      server.fetch(new URL(`/api/session/${sessionID}`, "http://opencode.local"), {
        method: "PATCH",
        headers: { authorization: basic(legacy), "content-type": "application/json" },
        body: JSON.stringify({ title: "legacy" }),
      }),
    )
    expect(patch.status).toBe(401)
    expect(yield* Effect.promise(() => patch.text())).toContain("Pair this device again")
  }),
)

run("a controller answers a global form without a session lease", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-global-form-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const controller = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    if (!controller) throw new Error("Expected a controller token")
    const controllerCall = caller(server, controller, tmp.path)
    const created = yield* Effect.promise(() =>
      controllerCall(
        "POST",
        "/api/session/global/form",
        { "x-opencode-client-id": "laptop" },
        {
          title: "MCP sign-in",
          metadata: {},
          fields: [{ key: "token", type: "string", title: "Token" }],
        },
      ),
    )
    expect(created.status).toBe(200)
    const formID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id
    const reply = yield* Effect.promise(() =>
      controllerCall(
        "POST",
        `/api/session/global/form/${formID}/reply`,
        { "x-opencode-client-id": "laptop" },
        { answer: { token: "abc" } },
      ),
    )
    expect(reply.status).toBe(204)
  }),
)

run("viewer presence fills three seats and refuses the fifth device", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-viewer-cap-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const controller = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    if (!controller) throw new Error("Expected a controller token")
    const controllerCall = caller(server, controller, tmp.path)
    const created = yield* Effect.promise(() => controllerCall("POST", "/api/session", {}, {}))
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id
    const claim = yield* Effect.promise(() =>
      controllerCall("POST", `/api/session/${sessionID}/control/claim`, { "x-opencode-client-id": "laptop" }),
    )
    expect(claim.status).toBe(200)

    const presence = (device: string) => {
      const token = ServerAuth.issueSession(config, Date.now(), { role: "viewer", deviceId: device })
      if (!token) throw new Error("Expected a viewer token")
      return caller(server, token, tmp.path)("POST", `/api/session/${sessionID}/control/presence`, {
        "x-opencode-client-id": "app-install-client-id",
      })
    }
    for (const device of ["viewer-1", "viewer-2", "viewer-3"]) {
      const response = yield* Effect.promise(() => presence(device))
      expect({ device, status: response.status }).toEqual({ device, status: 200 })
    }
    const fifth = yield* Effect.promise(() => presence("viewer-4"))
    expect(fifth.status).toBe(409)
  }),
)

run("a viewer cannot read VCS outside a session", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-viewer-vcs-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const viewer = ServerAuth.issueSession(config, Date.now(), { role: "viewer", deviceId: "phone" })
    if (!viewer) throw new Error("Expected a viewer token")
    const url = new URL("/api/vcs", "http://opencode.local")
    url.searchParams.set("location[directory]", "/")
    const response = yield* Effect.promise(() => server.fetch(url, { headers: { authorization: basic(viewer) } }))
    expect(response.status).toBe(401)
  }),
)

run("a viewer loads the transcript", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-viewer-transcript-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const viewer = ServerAuth.issueSession(config, Date.now(), { role: "viewer", deviceId: "phone" })
    const controller = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    if (!viewer || !controller) throw new Error("Expected session tokens")
    const created = yield* Effect.promise(() => caller(server, controller, tmp.path)("POST", "/api/session", {}, {}))
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id
    const messages = yield* Effect.promise(() =>
      caller(server, viewer, tmp.path)("GET", `/api/session/${sessionID}/message`),
    )
    expect(messages.status).toBe(200)
    expect((yield* Effect.promise(() => messages.json())) as { data: unknown[] }).toHaveProperty("data")
  }),
)
