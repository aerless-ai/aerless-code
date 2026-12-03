import {
  agent,
  RequestError,
  type AgentHandlerContext,
  type AgentNotificationHandlersByMethod,
  type AgentNotificationMethod,
  type AgentRequestHandlersByMethod,
  type AgentRequestMethod,
  type JsonRpcId,
  type Stream,
} from "@agentclientprotocol/sdk"
import type { OpenCodeClient } from "@opencode/client/effect"
import { Cause, Deferred, Effect, Ref, Result, Schema, type Scope } from "effect"
import { ACPCapabilities } from "./capabilities"
import { ACPCatalog } from "./catalog"
import { ACPClient } from "./client"
import { ACPConnection } from "./connection"
import { ACPError } from "./error"
import type * as ACPProviders from "./providers"
import { ACPService } from "./service"
import { ACPSessions } from "./sessions"
import { ACPTurn } from "./turn"

type HandlerContext<Params> = AgentHandlerContext<Params> & { readonly requestId?: JsonRpcId }

// Untraced so request spans parent to the caller's span instead of a setup span that has already ended.
export const connect = Effect.fnUntraced(function* (client: OpenCodeClient, stream: Stream) {
  const run = Effect.runPromiseWith(yield* Effect.context<Scope.Scope>())
  const catalog = yield* ACPCatalog.make(client)
  // Requests can dispatch before the service below is built.
  const ready = yield* Deferred.make<{
    readonly service: ACPService.Interface
    readonly connection: ACPConnection.Interface
  }>()
  const handle =
    <Params, A>(
      call: (service: ACPService.Interface, ctx: AgentHandlerContext<Params>) => Effect.Effect<A, ACPError.Failure>,
    ) =>
    (name: string) => {
      const handler = Effect.fn(name)(
        function* (ctx: HandlerContext<Params>) {
          const connected = yield* Deferred.await(ready)
          if (ctx.requestId === undefined) return yield* call(connected.service, ctx)
          return yield* call(connected.service, ctx).pipe(
            Effect.provideService(ACPConnection.Responded, connected.connection.responded(ctx.requestId)),
          )
        },
        Effect.catchTags({
          ACPCatalogLoadError: (error) => ACPClient.classify(error.cause),
          ACPCatalogNotReadyError: (error) =>
            Effect.fail(new ACPError.ServiceFailureError({ safeMessage: error.message, errorName: "CatalogNotReady" })),
        }),
        Effect.mapError((error) => (error instanceof RequestError ? error : ACPError.toRequestError(error))),
        Effect.tapCauseIf(Cause.hasDies, (cause) => Effect.logError("ACP request failed", cause)),
        Effect.catchDefect((defect) => Effect.fail(ACPError.toRequestError(ACPError.fromUnknown(defect)))),
      )
      return (ctx: HandlerContext<Params>) => run(handler(ctx))
    }
  const app = agent({ name: "opencode" })
  const request = <Method extends AgentRequestMethod>(
    method: Method,
    make: (name: string) => AgentRequestHandlersByMethod[Method],
  ) => app.onRequest(method, make(spanName(method)))
  const notification = <Method extends AgentNotificationMethod>(
    method: Method,
    make: (name: string) => AgentNotificationHandlersByMethod[Method],
  ) => app.onNotification(method, make(spanName(method)))

  request(
    "initialize",
    handle((service, ctx) => service.initialize(ctx.params)),
  )
  request(
    "authenticate",
    handle((service, ctx) => service.authenticate(ctx.params)),
  )
  request(
    "session/new",
    handle((service, ctx) => service.newSession(ctx.params)),
  )
  request(
    "session/load",
    handle((service, ctx) => service.loadSession(ctx.params)),
  )
  request(
    "session/list",
    handle((service, ctx) => service.listSessions(ctx.params)),
  )
  request(
    "session/delete",
    handle((service, ctx) => service.deleteSession(ctx.params)),
  )
  request(
    "session/resume",
    handle((service, ctx) => service.resumeSession(ctx.params)),
  )
  request(
    "session/close",
    handle((service, ctx) => service.closeSession(ctx.params)),
  )
  request(
    "session/fork",
    handle((service, ctx) => service.forkSession(ctx.params)),
  )
  request(
    "session/set_config_option",
    handle((service, ctx) => service.setSessionConfigOption(ctx.params)),
  )
  request(
    "session/set_mode",
    handle((service, ctx) => service.setSessionMode(ctx.params)),
  )
  request(
    "session/prompt",
    handle((service, ctx) => service.prompt(ctx.params, ctx.signal)),
  )
  notification(
    "session/cancel",
    handle((service, ctx) => service.cancel(ctx.params)),
  )
  // Interim extension until ACP has native mid-turn steering.
  app.onRequest(
    "_session/steering",
    parseSteering,
    handle<ACPTurn.SteeringRequest, ACPTurn.SteeringResponse>((service, ctx) => service.steer(ctx.params))(
      spanName("_session/steering"),
    ),
  )
  app.onRequest(
    "_aerless/session/revert",
    parseRevert,
    handle<ACPService.RevertRequest, ACPService.RevertResponse>((service, ctx) => service.revertSession(ctx.params))(
      spanName("_aerless/session/revert"),
    ),
  )
  app.onRequest(
    "_aerless/session/rename",
    parseRename,
    handle<ACPService.RenameRequest, {}>((service, ctx) => service.renameSession(ctx.params))(
      spanName("_aerless/session/rename"),
    ),
  )
  app.onRequest(
    "_aerless/providers/list",
    (params: unknown) => params,
    handle<unknown, ReadonlyArray<ACPProviders.ProviderSummary>>((service) => service.listProviders())(
      spanName("_aerless/providers/list"),
    ),
  )
  app.onRequest(
    "_aerless/providers/connect",
    parseConnect,
    handle<ACPProviders.ConnectRequest, ReadonlyArray<ACPProviders.ProviderModel>>((service, ctx) =>
      service.connectProvider(ctx.params),
    )(spanName("_aerless/providers/connect")),
  )
  app.onRequest(
    "_aerless/providers/disconnect",
    parseDisconnect,
    handle<ACPProviders.DisconnectRequest, {}>((service, ctx) => service.disconnectProvider(ctx.params))(
      spanName("_aerless/providers/disconnect"),
    ),
  )
  const acp = ACPConnection.make(app, stream)
  const connection = acp.connection
  const sessions = yield* ACPSessions.make({ client, connection, catalog })
  const capabilities = yield* Ref.make(ACPCapabilities.parse(undefined))
  const turn = yield* ACPTurn.make({ client, connection, sessions, catalog, capabilities })
  yield* Deferred.succeed(ready, {
    service: ACPService.make({ client, connection, catalog, sessions, capabilities, turn }),
    connection,
  })
  return acp.agent
})

const Steering = Schema.Struct({ sessionId: Schema.String, prompt: Schema.mutable(Schema.Array(Schema.Any)) })

function parseSteering(params: unknown) {
  return Schema.decodeUnknownResult(Steering)(params).pipe(
    Result.getOrThrowWith((error) => RequestError.invalidParams({ details: error.message })),
  )
}

const Revert = Schema.Struct({
  sessionId: Schema.String,
  messageId: Schema.optional(Schema.String),
  fromEnd: Schema.optional(Schema.Int),
  expectText: Schema.optional(Schema.String),
  files: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter(
    (value) =>
      (value.messageId === undefined) !== (value.fromEnd === undefined) ||
      "name the message by messageId or fromEnd, not both",
  ),
)

function parseRevert(params: unknown) {
  return Schema.decodeUnknownResult(Revert)(params).pipe(
    Result.getOrThrowWith((error) => RequestError.invalidParams({ details: error.message })),
  )
}

const Rename = Schema.Struct({
  sessionId: Schema.String,
  title: Schema.String,
})

function parseRename(params: unknown) {
  return Schema.decodeUnknownResult(Rename)(params).pipe(
    Result.getOrThrowWith((error) => RequestError.invalidParams({ details: error.message })),
  )
}

const Connect = Schema.Struct({ providerId: Schema.String, apiKey: Schema.String })
const Disconnect = Schema.Struct({ providerId: Schema.String })

function parseConnect(params: unknown) {
  return Schema.decodeUnknownResult(Connect)(params).pipe(
    // Not `error.message`: a decode message can quote the offending value, and a key must never be echoed.
    Result.getOrThrowWith(() => RequestError.invalidParams({ details: "providerId and apiKey are required" })),
  )
}

function parseDisconnect(params: unknown) {
  return Schema.decodeUnknownResult(Disconnect)(params).pipe(
    Result.getOrThrowWith((error) => RequestError.invalidParams({ details: error.message })),
  )
}

const spanName = (method: string) => `cli.acp.${method.replaceAll("/", ".")}`

export * as ACP from "./agent"
