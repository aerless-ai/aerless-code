import type { OpenCodeClient } from "@opencode/client/effect"
import { Effect, Schedule } from "effect"
import { integrationPriority } from "../commands/handlers/auth/shared"
import { ACPClient } from "./client"
import { ACPError } from "./error"

/** Extensions `_aerless/providers/list`, `/connect` and `/disconnect`: other providers with the user's own key. */
export type ProviderSummary = {
  readonly id: string
  readonly name: string
  /** `key`: paste an API key; `oauth`: sign in from a terminal; `none`: set up outside the agent (environment). */
  readonly authKinds: ReadonlyArray<"key" | "oauth" | "none">
  readonly connected: boolean
  readonly modelCount: number
}
export type ProviderModel = { readonly id: string; readonly name: string; readonly context: number }
export type ConnectRequest = { readonly providerId: string; readonly apiKey: string }
export type DisconnectRequest = { readonly providerId: string }

// The AERLESS gateway is the agent's own provider: its key is the account's, never set here.
const OWN_PROVIDER = "aerless"
// The upstream project's own paid gateways: not offered inside AERLESS.
const HIDDEN = new Set([OWN_PROVIDER, "opencode", "opencode-go"])
const location = () => ({ directory: process.cwd() })
const refused = (message: string, field: string) => new ACPError.InvalidRequestError({ message, field })
const poll = Schedule.spaced("25 millis").pipe(Schedule.upTo({ duration: "5 seconds" }))

export function make(client: OpenCodeClient) {
  // A cold Location answers reads before its plugins (the models.dev catalog among them) have activated, so the first
  // list came back empty. Wait for activation the way the session catalog does (catalog.ts).
  const integrations = () =>
    client.plugin.list({ location: location() }).pipe(
      Effect.repeat({ until: (plugins) => plugins.data.length > 0, schedule: poll }),
      Effect.ignore,
      Effect.andThen(client.integration.list({ location: location() })),
      Effect.map((response) => response.data),
      Effect.catch(ACPClient.classify),
    )

  const find = Effect.fnUntraced(function* (providerId: string) {
    const found =
      HIDDEN.has(providerId) ? undefined : (yield* integrations()).find((item) => item.id === providerId)
    if (!found || found.metadata?.source === "mcp") return yield* refused("unknown provider", "providerId")
    return found
  })

  const modelsOf = Effect.fnUntraced(function* (providerId: string) {
    const [providers, models] = yield* Effect.all([
      client.provider.list({ location: location() }),
      client.model.list({ location: location() }),
    ]).pipe(Effect.catch(ACPClient.classify))
    const ids = new Set<string>(
      providers.data.filter((item) => (item.integrationID ?? item.id) === providerId).map((item) => item.id),
    )
    ids.add(providerId)
    return models.data
      .filter((model) => ids.has(model.providerID) && (model.type === undefined || model.type === "chat"))
      .map(
        (model): ProviderModel => ({
          id: `${model.providerID}/${model.id}`,
          name: model.name,
          context: model.limit.context,
        }),
      )
  })

  return {
    list: Effect.fnUntraced(function* () {
      const [items, providers, models] = yield* Effect.all([
        integrations(),
        client.provider.list({ location: location() }),
        client.model.list({ location: location() }),
      ]).pipe(Effect.catch(ACPClient.classify))
      const counts = new Map<string, number>()
      for (const model of models.data) counts.set(model.providerID, (counts.get(model.providerID) ?? 0) + 1)
      const countFor = (id: string) =>
        providers.data
          .filter((item) => (item.integrationID ?? item.id) === id)
          .reduce((sum, item) => sum + (counts.get(item.id) ?? 0), 0) ||
        (counts.get(id) ?? 0)
      return items
        .filter((item) => !HIDDEN.has(item.id) && item.metadata?.source !== "mcp")
        .map((item) => {
          const kinds = new Set(
            item.methods
              .filter((method) => method.type !== "env")
              .map((method) => (method.type === "key" ? "key" : "oauth")),
          )
          return {
            id: item.id,
            name: item.name,
            authKinds:
              kinds.size > 0 ? (["key", "oauth"] as const).filter((kind) => kinds.has(kind)) : (["none"] as const),
            connected: item.connections.length > 0,
            modelCount: countFor(item.id),
          } satisfies ProviderSummary
        })
        .filter((item) => item.connected || item.authKinds[0] !== "none")
        .toSorted(
          (a, b) =>
            (integrationPriority.get(a.id) ?? integrationPriority.size) -
              (integrationPriority.get(b.id) ?? integrationPriority.size) || a.name.localeCompare(b.name),
        )
    }),

    connect: Effect.fnUntraced(function* (params: ConnectRequest) {
      const integration = yield* find(params.providerId)
      const method = integration.methods.find((item) => item.type === "key")
      if (!method) return yield* refused("this provider cannot use an API key", "providerId")
      if (method.form?.length) return yield* refused("this provider needs more than a key", "providerId")
      const key = params.apiKey.trim()
      if (!key) return yield* refused("the API key is empty", "apiKey")
      // The same call `auth login` makes; the key goes into the credential store and nowhere else.
      yield* client.integration.connect
        .key({ integrationID: integration.id, key, location: location() })
        .pipe(Effect.catch(ACPClient.classify))
      // The catalog refreshes a moment after the credential lands.
      for (let attempt = 0; attempt < 6; attempt++) {
        const models = yield* modelsOf(integration.id)
        if (models.length > 0 || attempt === 5) return models
        yield* Effect.sleep("300 millis")
      }
      return []
    }),

    disconnect: Effect.fnUntraced(function* (params: DisconnectRequest) {
      const integration = yield* find(params.providerId)
      const stored = integration.connections.filter((connection) => connection.type === "credential")
      if (stored.length === 0) return yield* refused("no key is saved for this provider", "providerId")
      for (const connection of stored)
        yield* client.credential.remove({ credentialID: connection.id }).pipe(Effect.catch(ACPClient.classify))
      return {}
    }),
  }
}
export type Providers = ReturnType<typeof make>
