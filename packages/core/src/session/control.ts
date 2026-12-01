export * as SessionControl from "./control"

import { Bus } from "../bus"
import type { Database } from "../database/database"
import { SessionControlTable } from "./sql"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionID } from "@opencode/schema/session-id"
import { and, eq, lt } from "drizzle-orm"
import { Effect, Schema } from "effect"

/** A controller lease lasts 30 seconds and the client renews it every 10. */
export const LEASE_MS = 30_000
export const HEARTBEAT_MS = 10_000
/** One controller and three viewers. */
export const MAX_DEVICES = 4
export const MAX_VIEWERS = 3

export type Role = "controller" | "viewer"

export class Conflict extends Schema.TaggedError<Conflict>()("SessionControl.Conflict", {
  message: Schema.String,
}) {}

export class Stale extends Schema.TaggedError<Stale>()("SessionControl.Stale", {
  message: Schema.String,
}) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()("SessionControl.Forbidden", {
  message: Schema.String,
}) {}

export interface Device {
  readonly clientID: string
  readonly role: Role
  readonly expiresAt: number
  readonly generation: number
}

export interface Status {
  readonly controller?: Device
  readonly devices: ReadonlyArray<Device>
  readonly generation: number
}

export interface Interface {
  readonly status: (sessionID: string) => Effect.Effect<Status>
  readonly join: (sessionID: string, clientID: string, role: Role) => Effect.Effect<Device, Conflict>
  readonly claim: (sessionID: string, clientID: string) => Effect.Effect<Device, Conflict>
  readonly heartbeat: (sessionID: string, clientID: string) => Effect.Effect<Device, Conflict>
  /** Registers or renews a viewer's seat, which is capped at three per session. */
  readonly presence: (sessionID: string, clientID: string) => Effect.Effect<Device, Conflict>
  readonly takeover: (sessionID: string, clientID: string) => Effect.Effect<Device, Conflict>
  readonly release: (sessionID: string, clientID: string) => Effect.Effect<void>
  readonly check: (sessionID: string, clientID: string, generation: number) => Effect.Effect<Device, Forbidden | Stale>
}

/** The lease store over one database and bus, built by the server that owns them. */
export function make(db: Database.Interface["db"], bus: Bus.Interface): Interface {
  const now = () => Date.now()

  const rows = (sessionID: string) =>
    db
      .select()
      .from(SessionControlTable)
      .where(eq(SessionControlTable.session_id, sessionID as SessionID))
      .all()
      .pipe(Effect.orDie)

  const publish = (sessionID: string, action: SessionEvent.Control["data"]["action"], device?: Device) =>
    bus
      .publish(SessionEvent.Control, {
        sessionID: sessionID as SessionID,
        action,
        controllerID: device?.role === "controller" ? device.clientID : undefined,
        generation: device?.generation ?? 0,
        role: device?.role,
        expiresAt: device?.expiresAt,
      })
      .pipe(Effect.asVoid)

  // Expired rows are cleared before every decision, so a crashed controller never blocks the session for long.
  const prune = Effect.fnUntraced(function* (sessionID: string) {
    const expired = yield* db
      .select()
      .from(SessionControlTable)
      .where(and(eq(SessionControlTable.session_id, sessionID as SessionID), lt(SessionControlTable.expires_at, now())))
      .all()
      .pipe(Effect.orDie)
    if (expired.length === 0) return
    yield* db
      .delete(SessionControlTable)
      .where(and(eq(SessionControlTable.session_id, sessionID as SessionID), lt(SessionControlTable.expires_at, now())))
      .run()
      .pipe(Effect.orDie)
    if (expired.some((row) => row.role === "controller")) yield* publish(sessionID, "expiry")
  })

  const upsert = (sessionID: string, clientID: string, role: Role, generation: number) =>
    db
      .insert(SessionControlTable)
      .values({
        session_id: sessionID as SessionID,
        client_id: clientID,
        role,
        generation,
        expires_at: now() + LEASE_MS,
        time_created: now(),
        time_updated: now(),
      })
      .onConflictDoUpdate({
        target: [SessionControlTable.session_id, SessionControlTable.client_id],
        set: { role, generation, expires_at: now() + LEASE_MS, time_updated: now() },
      })
      .run()
      .pipe(Effect.orDie)

  // One IMMEDIATE transaction per decision, so concurrent claims serialize and the device count cannot be exceeded.
  const transact = <A, E>(effect: Effect.Effect<A, E>) =>
    db
      .transaction(() => effect, { behavior: "immediate" })
      // A storage failure is a defect; a lease conflict is the caller's answer.
      .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)))

  const decide = <A, E>(
    sessionID: string,
    body: (current: ReadonlyArray<typeof SessionControlTable.$inferSelect>) => Effect.Effect<A, E>,
  ) =>
    transact(
      Effect.gen(function* () {
        yield* prune(sessionID)
        return yield* body(yield* rows(sessionID))
      }),
    )

  const join = Effect.fn("SessionControl.join")(function* (sessionID: string, clientID: string, role: Role) {
    const device = yield* decide(sessionID, (current) => {
      const existing = current.find((row) => row.client_id === clientID)
      if (!existing && current.length >= MAX_DEVICES)
        return Effect.fail(
          new Conflict({
            message: `This session already has ${MAX_DEVICES} devices. Disconnect one before pairing another.`,
          }),
        )
      if (!existing && role === "viewer" && current.filter((row) => row.role === "viewer").length >= MAX_VIEWERS)
        return Effect.fail(new Conflict({ message: `This session already has ${MAX_VIEWERS} viewers.` }))
      const generation = existing?.generation ?? current.reduce((max, row) => Math.max(max, row.generation), 0)
      return upsert(sessionID, clientID, role, generation).pipe(
        Effect.as({ clientID, role, generation, expiresAt: now() + LEASE_MS }),
      )
    })
    return device
  })

  const claim = Effect.fn("SessionControl.claim")(function* (sessionID: string, clientID: string) {
    const device = yield* decide(sessionID, (current) => {
      const controller = current.find((row) => row.role === "controller")
      if (controller && controller.client_id !== clientID)
        return Effect.fail(new Conflict({ message: `${controller.client_id} is in control of this session` }))
      const existing = current.find((row) => row.client_id === clientID)
      if (!existing && current.length >= MAX_DEVICES)
        return Effect.fail(
          new Conflict({ message: `This session already has ${MAX_DEVICES} devices. Disconnect one first.` }),
        )
      const generation = existing?.generation ?? Math.max(1, ...current.map((row) => row.generation))
      return upsert(sessionID, clientID, "controller", generation).pipe(
        Effect.as({ clientID, role: "controller" as const, generation, expiresAt: now() + LEASE_MS }),
      )
    })
    yield* publish(sessionID, "claim", device)
    return device
  })

  const takeover = Effect.fn("SessionControl.takeover")(function* (sessionID: string, clientID: string) {
    const device = yield* decide(sessionID, (current) => {
      const existing = current.find((row) => row.client_id === clientID)
      // Taking over must never add a fifth row; a new device needs a free seat.
      if (!existing && current.length >= MAX_DEVICES)
        return Effect.fail(
          new Conflict({ message: `This session already has ${MAX_DEVICES} devices. Disconnect one first.` }),
        )
      const generation = Math.max(0, ...current.map((row) => row.generation)) + 1
      // The previous controller keeps its row as a viewer, so the device count is unchanged.
      return db
        .update(SessionControlTable)
        .set({ role: "viewer", time_updated: now() })
        .where(
          and(eq(SessionControlTable.session_id, sessionID as SessionID), eq(SessionControlTable.role, "controller")),
        )
        .run()
        .pipe(
          Effect.orDie,
          Effect.andThen(upsert(sessionID, clientID, "controller", generation)),
          Effect.as({ clientID, role: "controller" as const, generation, expiresAt: now() + LEASE_MS }),
        )
    })
    yield* publish(sessionID, "takeover", device)
    return device
  })

  return {
    status: Effect.fn("SessionControl.status")(function* (sessionID) {
      yield* prune(sessionID)
      const current = yield* rows(sessionID)
      const devices = current.map((row) => ({
        clientID: row.client_id,
        role: row.role,
        expiresAt: row.expires_at,
        generation: row.generation,
      }))
      return {
        controller: devices.find((device) => device.role === "controller"),
        devices,
        generation: Math.max(0, ...devices.map((device) => device.generation)),
      }
    }),
    join,
    claim,
    heartbeat: Effect.fn("SessionControl.heartbeat")(function* (sessionID, clientID) {
      return yield* claim(sessionID, clientID)
    }),
    presence: Effect.fn("SessionControl.presence")(function* (sessionID, clientID) {
      const device = yield* join(sessionID, clientID, "viewer")
      yield* publish(sessionID, "heartbeat", device)
      return device
    }),
    takeover,
    release: Effect.fn("SessionControl.release")(function* (sessionID, clientID) {
      yield* db
        .delete(SessionControlTable)
        .where(
          and(eq(SessionControlTable.session_id, sessionID as SessionID), eq(SessionControlTable.client_id, clientID)),
        )
        .run()
        .pipe(Effect.orDie)
      yield* publish(sessionID, "release")
    }),
    check: Effect.fn("SessionControl.check")(function* (sessionID, clientID, generation) {
      yield* prune(sessionID)
      const current = yield* rows(sessionID)
      const row = current.find((device) => device.client_id === clientID)
      if (!row || row.role !== "controller" || row.expires_at <= now())
        return yield* new Forbidden({ message: "This device does not hold control of the session" })
      if (row.generation !== generation)
        return yield* new Stale({
          message: `Control generation ${generation} is stale; the session is at generation ${row.generation}`,
        })
      return {
        clientID: row.client_id,
        role: row.role,
        generation: row.generation,
        expiresAt: row.expires_at,
      }
    }),
  }
}
