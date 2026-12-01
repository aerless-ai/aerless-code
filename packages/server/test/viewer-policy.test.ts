import { expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { ServerAuth } from "../src/auth"
import { serveRoutes } from "./fixture/routes"

const password = "secret"
const config = { password: Option.some(password), username: "opencode" }

// The route layer leaves request services in its type; the handler answers from the context it was built with.
const run = (name: string, body: () => Effect.Effect<void, unknown, unknown>) =>
  test(name, () =>
    Effect.runPromise(Effect.scoped(body() as Effect.Effect<void, unknown, import("effect").Scope.Scope>)),
  )

run("a viewer is refused every sensitive route and allowed the conversation routes", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-viewer-policy-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const viewer = ServerAuth.issueSession(config, Date.now(), { role: "viewer", deviceId: "phone" })
    if (!viewer) throw new Error("Expected a viewer token")
    const call = (method: string, route: string, token = viewer, headers: Record<string, string> = {}) => {
      const url = new URL(route, "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      return server.fetch(url, {
        method,
        headers: { authorization: `Basic ${btoa(`opencode:${token}`)}`, ...headers },
        body: method === "GET" ? undefined : JSON.stringify({ text: "hello" }),
      })
    }

    const created = yield* Effect.promise(() => call("POST", "/api/session", password))
    expect(created.status).toBe(200)
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id

    for (const route of [
      "/api/credential",
      "/api/integration",
      "/api/plugin",
      "/api/mcp",
      "/api/config",
      "/api/pty",
      "/api/shell",
    ]) {
      const response = yield* Effect.promise(() => call("GET", route))
      expect({ route, status: response.status }).toEqual({ route, status: 401 })
    }
    for (const route of ["/api/session", "/api/info", `/api/session/${sessionID}`, "/api/project", "/api/vcs"]) {
      const response = yield* Effect.promise(() => call("GET", route))
      expect({ route, status: response.status }).toEqual({ route, status: 200 })
    }
    const write = yield* Effect.promise(() => call("POST", "/api/experimental/fs/write"))
    expect(write.status).toBe(401)
    const prompt = yield* Effect.promise(() => call("POST", `/api/session/${sessionID}/prompt`))
    expect(prompt.status).toBe(401)
    const control = yield* Effect.promise(() => call("GET", `/api/session/${sessionID}/control`))
    expect(control.status).toBe(200)
    expect((yield* Effect.promise(() => control.json())) as { role: string }).toMatchObject({ role: "viewer" })
  }),
)

run("a controller lease is required to mutate a session, and a stale generation is refused", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-control-lease-")
    const server = yield* serveRoutes({
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: "{}" },
    })
    const token = ServerAuth.issueSession(config, Date.now(), { role: "controller", deviceId: "laptop" })
    if (!token) throw new Error("Expected a controller token")
    const call = (method: string, route: string, headers: Record<string, string> = {}, auth = token) => {
      const url = new URL(route, "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      return server.fetch(url, {
        method,
        headers: { authorization: `Basic ${btoa(`opencode:${auth}`)}`, ...headers },
        body: method === "GET" ? undefined : JSON.stringify({ text: "hello" }),
      })
    }

    const created = yield* Effect.promise(() => call("POST", "/api/session", {}, password))
    const sessionID = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id
    const route = `/api/session/${sessionID}/control`
    const client = { "x-opencode-client-id": "device-a" }

    // A controller token without a lease cannot prompt; the local password still can.
    expect((yield* Effect.promise(() => call("POST", `/api/session/${sessionID}/prompt`, client))).status).toBe(403)
    expect((yield* Effect.promise(() => call("POST", `/api/session/${sessionID}/prompt`, {}, password))).status).toBe(
      200,
    )

    const claimed = yield* Effect.promise(() => call("POST", `${route}/claim`, client))
    expect(claimed.status).toBe(200)
    const lease = (yield* Effect.promise(() => claimed.json())) as { generation: number }
    expect(lease.generation).toBe(1)

    const second = { "x-opencode-client-id": "device-b" }
    const takeover = yield* Effect.promise(() => call("POST", `${route}/takeover`, second))
    expect(takeover.status).toBe(200)
    const next = (yield* Effect.promise(() => takeover.json())) as { generation: number; token?: string }
    expect(next.generation).toBe(2)
    expect(next.token).toBeDefined()

    const stale = yield* Effect.promise(() =>
      call("POST", `/api/session/${sessionID}/prompt`, {
        ...second,
        "x-opencode-control-generation": String(lease.generation),
      }),
    )
    expect(stale.status).toBe(403)
    const current = yield* Effect.promise(() =>
      call("POST", `/api/session/${sessionID}/prompt`, {
        ...second,
        "x-opencode-control-generation": String(next.generation),
      }),
    )
    expect(current.status).toBe(200)
  }),
)
