export * as ServerPairing from "./pairing"

import { Cache, Context, Duration, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { randomBytes } from "node:crypto"
import { ServerAuth } from "./auth"

const TTL = Duration.minutes(5)

export interface IssueInput {
  readonly role?: ServerAuth.Role
  readonly deviceId?: string
}

export interface Code {
  readonly code: string
  readonly expires_in: number
  readonly role: ServerAuth.Role
  readonly deviceId: string
}

export interface Grant {
  readonly role: ServerAuth.Role
  readonly deviceId: string
}

export interface Interface {
  readonly issue: (input?: IssueInput) => Effect.Effect<Code>
  readonly consume: (code: string) => Effect.Effect<Grant | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ServerPairing") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const cache = yield* Cache.make<string, Grant | undefined>({
      capacity: 1_000,
      lookup: () => Effect.succeed(undefined),
      timeToLive: TTL,
    })
    return Service.of({
      issue: Effect.fn("ServerPairing.issue")(function* (input = {}) {
        const code = randomBytes(16).toString("base64url")
        const grant = {
          role: input.role ?? "controller",
          deviceId: ServerAuth.deviceId(input.deviceId),
        }
        yield* Cache.set(cache, code, grant)
        return { code, expires_in: Duration.toSeconds(TTL), ...grant }
      }),
      // One atomic check-and-remove: two devices redeeming the same link cannot both get a token.
      consume: Effect.fn("ServerPairing.consume")(function* (code) {
        let grant: Grant | undefined
        const removed = yield* Cache.invalidateWhen(cache, code, (value) => {
          grant = value
          return true
        })
        return removed ? grant : undefined
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
