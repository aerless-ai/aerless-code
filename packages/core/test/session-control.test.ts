import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SessionControl } from "@opencode/core/session/control"
import { SessionControlTable } from "@opencode/core/session/sql"
import { eq } from "drizzle-orm"

const layer = AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node]))

const run = <A, E>(sessionID: string, effect: Effect.Effect<A, E, Database.Service | Bus.Service>) =>
  Effect.gen(function* () {
    // The fixture session is not inserted; control only needs its id.
    const db = (yield* Database.Service).db
    yield* db.run("PRAGMA foreign_keys = OFF")
    return yield* effect
  }).pipe(Effect.provide(layer), Effect.scoped, Effect.runPromise)

describe("session control", () => {
  test("claims, takes over with a new generation, and rejects a stale generation", async () => {
    const sessionID = "ses_control_claim"
    const result = await run(
      sessionID,
      Effect.gen(function* () {
        const control = SessionControl.make((yield* Database.Service).db, yield* Bus.Service)
        const first = yield* control.claim(sessionID, "client-a")
        const takeover = yield* control.takeover(sessionID, "client-b")
        const stale = yield* control.check(sessionID, "client-b", first.generation).pipe(Effect.flip)
        const current = yield* control.check(sessionID, "client-b", takeover.generation)
        const status = yield* control.status(sessionID)
        return { first, takeover, stale, current, status }
      }),
    )

    expect(result.first.generation).toBe(1)
    expect(result.takeover.generation).toBe(2)
    expect(result.stale._tag).toBe("SessionControl.Stale")
    expect(result.current.clientID).toBe("client-b")
    expect(result.status.controller?.clientID).toBe("client-b")
    expect(result.status.devices.find((device) => device.clientID === "client-a")?.role).toBe("viewer")
  })

  test("caps a session at one controller and three viewers", async () => {
    const sessionID = "ses_control_cap"
    const error = await run(
      sessionID,
      Effect.gen(function* () {
        const control = SessionControl.make((yield* Database.Service).db, yield* Bus.Service)
        yield* control.join(sessionID, "viewer-1", "viewer")
        yield* control.join(sessionID, "viewer-2", "viewer")
        yield* control.join(sessionID, "viewer-3", "viewer")
        return yield* control.join(sessionID, "viewer-4", "viewer").pipe(Effect.flip)
      }),
    )

    expect(error._tag).toBe("SessionControl.Conflict")
    expect(error.message).toContain("3 viewers")
  })

  test("a takeover by a new device never creates a fifth row", async () => {
    const sessionID = "ses_control_takeover_cap"
    const result = await run(
      sessionID,
      Effect.gen(function* () {
        const control = SessionControl.make((yield* Database.Service).db, yield* Bus.Service)
        yield* control.join(sessionID, "viewer-1", "viewer")
        yield* control.join(sessionID, "viewer-2", "viewer")
        yield* control.join(sessionID, "viewer-3", "viewer")
        yield* control.claim(sessionID, "client-a")
        const conflict = yield* control.takeover(sessionID, "client-new").pipe(Effect.flip)
        const status = yield* control.status(sessionID)
        return { conflict, status }
      }),
    )

    expect(result.conflict._tag).toBe("SessionControl.Conflict")
    expect(result.status.devices).toHaveLength(4)
    expect(result.status.controller?.clientID).toBe("client-a")
  })

  test("three viewers fill the viewer seats even before a controller claims", async () => {
    const sessionID = "ses_control_viewer_only_cap"
    const error = await run(
      sessionID,
      Effect.gen(function* () {
        const control = SessionControl.make((yield* Database.Service).db, yield* Bus.Service)
        yield* control.presence(sessionID, "viewer-1")
        yield* control.presence(sessionID, "viewer-2")
        yield* control.presence(sessionID, "viewer-3")
        return yield* control.presence(sessionID, "viewer-4").pipe(Effect.flip)
      }),
    )

    expect(error._tag).toBe("SessionControl.Conflict")
    expect(error.message).toContain("3 viewers")
  })

  test("an expired viewer seat is pruned, so a new viewer can join", async () => {
    const sessionID = "ses_control_viewer_expiry"
    const result = await run(
      sessionID,
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const control = SessionControl.make(db, yield* Bus.Service)
        yield* control.presence(sessionID, "viewer-1")
        yield* control.presence(sessionID, "viewer-2")
        yield* control.presence(sessionID, "viewer-3")
        yield* db
          .update(SessionControlTable)
          .set({ expires_at: Date.now() - 1 })
          .where(eq(SessionControlTable.client_id, "viewer-1"))
          .run()
        const joined = yield* control.presence(sessionID, "viewer-4")
        const status = yield* control.status(sessionID)
        return { joined, status }
      }),
    )

    expect(result.joined.clientID).toBe("viewer-4")
    expect(result.status.devices.map((device) => device.clientID).sort()).toEqual(["viewer-2", "viewer-3", "viewer-4"])
  })

  test("concurrent claims give exactly one controller and one conflict", async () => {
    const sessionID = "ses_control_concurrent"
    const result = await run(
      sessionID,
      Effect.gen(function* () {
        const control = SessionControl.make((yield* Database.Service).db, yield* Bus.Service)
        const outcomes = yield* Effect.all(
          [
            control.claim(sessionID, "client-a").pipe(Effect.exit),
            control.claim(sessionID, "client-b").pipe(Effect.exit),
          ],
          { concurrency: "unbounded" },
        )
        return outcomes.map((outcome) => outcome._tag)
      }),
    )

    expect(result.filter((tag) => tag === "Success")).toHaveLength(1)
    expect(result.filter((tag) => tag === "Failure")).toHaveLength(1)
  })
})
