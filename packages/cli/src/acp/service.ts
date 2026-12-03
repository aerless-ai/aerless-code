import type { OpenCodeClient } from "@opencode/client/effect"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { FSUtil } from "@opencode/util/fs-util"
import { DateTime, Effect, Ref, Schema } from "effect"
import * as ACPProviders from "./providers"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import type {
  AuthenticateRequest,
  AuthenticateResponse,
  AuthMethod,
  CancelNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  DeleteSessionRequest,
  DeleteSessionResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  McpServer,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
} from "@agentclientprotocol/sdk"
import { OPENCODE_VERSION } from "../version"
import { ACPCapabilities, type Capabilities } from "./capabilities"
import type { ACPCatalog } from "./catalog"
import { ACPClient } from "./client"
import { configOptions, resolveChange } from "./config-option"
import type { ACPConnection } from "./connection"
import { ACPDirectories } from "./directories"
import { ACPError } from "./error"
import { ACPReplay } from "./replay"
import type { ACPSessions, Attached, SupportedMcpServer } from "./sessions"
import type { ACPTurn } from "./turn"

const AuthMethodID = "opencode-login"

// Compared on the first 200 characters, so attachments and long pastes do not matter.
const comparable = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200)

/** Extension `_aerless/session/revert`: name the message by its id, or by its place counted from the newest (1 = last). */
export type RevertRequest = {
  readonly sessionId: string
  readonly messageId?: string
  readonly fromEnd?: number
  /** The text the caller believes that message has; a different one reverts nothing. */
  readonly expectText?: string
  /** Put the files back as they were before that message; true unless said otherwise. */
  readonly files?: boolean
}
export type RevertResponse = { readonly messageId: string; readonly text: string; readonly files: readonly string[] }

/** Extension `_aerless/session/rename`: the chat's title, as the app shows it to the user. */
export type RenameRequest = { readonly sessionId: string; readonly title: string }

export interface Interface {
  readonly initialize: (input: InitializeRequest) => Effect.Effect<InitializeResponse>
  readonly authenticate: (input: AuthenticateRequest) => Effect.Effect<AuthenticateResponse, ACPError.Failure>
  readonly newSession: (input: NewSessionRequest) => Effect.Effect<NewSessionResponse, ACPError.Failure>
  readonly loadSession: (input: LoadSessionRequest) => Effect.Effect<LoadSessionResponse, ACPError.Failure>
  readonly listSessions: (input: ListSessionsRequest) => Effect.Effect<ListSessionsResponse, ACPError.Failure>
  readonly deleteSession: (input: DeleteSessionRequest) => Effect.Effect<DeleteSessionResponse, ACPError.Failure>
  readonly resumeSession: (input: ResumeSessionRequest) => Effect.Effect<ResumeSessionResponse, ACPError.Failure>
  readonly closeSession: (input: CloseSessionRequest) => Effect.Effect<CloseSessionResponse, ACPError.Failure>
  readonly forkSession: (input: ForkSessionRequest) => Effect.Effect<ForkSessionResponse, ACPError.Failure>
  readonly setSessionConfigOption: (
    input: SetSessionConfigOptionRequest,
  ) => Effect.Effect<SetSessionConfigOptionResponse, ACPError.Failure>
  readonly setSessionMode: (input: SetSessionModeRequest) => Effect.Effect<SetSessionModeResponse, ACPError.Failure>
  readonly prompt: (input: PromptRequest, signal: AbortSignal) => Effect.Effect<PromptResponse, ACPError.Failure>
  readonly revertSession: (input: RevertRequest) => Effect.Effect<RevertResponse, ACPError.Failure>
  readonly renameSession: (input: RenameRequest) => Effect.Effect<{}, ACPError.Failure>
  readonly listProviders: () => Effect.Effect<ReadonlyArray<ACPProviders.ProviderSummary>, ACPError.Failure>
  readonly connectProvider: (
    input: ACPProviders.ConnectRequest,
  ) => Effect.Effect<ReadonlyArray<ACPProviders.ProviderModel>, ACPError.Failure>
  readonly disconnectProvider: (input: ACPProviders.DisconnectRequest) => Effect.Effect<{}, ACPError.Failure>
  readonly steer: (input: ACPTurn.SteeringRequest) => Effect.Effect<ACPTurn.SteeringResponse, ACPError.Failure>
  readonly cancel: (input: CancelNotification) => Effect.Effect<void>
}

export function make(input: {
  readonly client: OpenCodeClient
  readonly connection: ACPConnection.Interface
  readonly catalog: ACPCatalog.Interface
  readonly sessions: ACPSessions.Interface
  readonly capabilities: Ref.Ref<Capabilities>
  readonly turn: ACPTurn.Interface
}): Interface {
  const providers = ACPProviders.make(input.client)
  const currentOptions = Effect.fnUntraced(function* (attached: Attached) {
    return configOptions(yield* input.catalog.get(attached.cwd), yield* Ref.get(attached.selection))
  })

  const withReload = <A>(attached: Attached, attempt: Effect.Effect<A, ACPError.Failure>) => {
    const retry = () => input.catalog.reload(attached.cwd).pipe(Effect.andThen(attempt))
    return attempt.pipe(
      Effect.catchTags({ ACPInvalidModelError: retry, ACPInvalidModeError: retry, ACPInvalidEffortError: retry }),
    )
  }

  const select = Effect.fnUntraced(function* (attached: Attached, configId: string, value: string) {
    const change = yield* resolveChange(
      yield* input.catalog.get(attached.cwd),
      yield* Ref.get(attached.selection),
      configId,
      value,
    )
    yield* input.sessions.select(attached, change)
  })

  const findSession = Effect.fnUntraced(function* (sessionId: string) {
    const sessionID = yield* ACPClient.decodeSessionID(sessionId)
    return yield* input.client.session.get({ sessionID }).pipe(Effect.catch(ACPClient.classify))
  })
  const getSession = Effect.fnUntraced(function* (sessionId: string, cwd: string) {
    const session = yield* findSession(sessionId)
    if (FSUtil.resolve(cwd) !== FSUtil.resolve(session.location.directory))
      return yield* new ACPError.SessionDirectoryMismatchError({ sessionId, cwd })
    return session
  })

  // A move lands through the session's inbox, so the new folder shows once the session reads back with it.
  const relocate = Effect.fnUntraced(function* (session: Session.Info, cwd: string) {
    yield* input.client.session
      .move({ sessionID: session.id, directory: AbsolutePath.make(cwd) })
      .pipe(Effect.catch(ACPClient.classify))
    for (let tries = 0; tries < 100; tries++) {
      const current = yield* input.client.session.get({ sessionID: session.id }).pipe(Effect.catch(ACPClient.classify))
      if (FSUtil.resolve(current.location.directory) === FSUtil.resolve(cwd)) return current
      yield* Effect.sleep("50 millis")
    }
    return yield* new ACPError.ServiceFailureError({ safeMessage: "The forked chat could not move to its folder." })
  })

  // Clients often open a session and close it without prompting; closing removes those instead of keeping an empty session.
  const unprompted = new Set<string>()
  const discardUnprompted = Effect.fnUntraced(
    function* (sessionId: string) {
      if (!unprompted.delete(sessionId)) return
      const sessionID = yield* ACPClient.decodeSessionID(sessionId)
      // Another client of the same server may have used it.
      const messages = yield* input.client.message.list({ sessionID, limit: 1 })
      if (messages.data.length === 0) yield* input.client.session.remove({ sessionID })
    },
    Effect.catch((error) => Effect.logWarning("ACP could not remove an unused session", error)),
  )

  return {
    initialize: Effect.fnUntraced(function* (params) {
      yield* Ref.set(input.capabilities, ACPCapabilities.parse(params.clientCapabilities))
      const authMethod: AuthMethod = {
        description: "Run `aerless-code auth login` in the terminal",
        name: "Sign in to Aerless",
        id: AuthMethodID,
        ...(params.clientCapabilities?.auth?.terminal ? { type: "terminal" as const, args: ["--login"] } : {}),
      }
      if (params.clientCapabilities?._meta?.["terminal-auth"] === true) {
        authMethod._meta = {
          "terminal-auth": { command: "aerless-code", args: ["auth", "login"], label: "Aerless Code Login" },
        }
      }
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: false },
          promptCapabilities: { embeddedContext: true, image: true },
          sessionCapabilities: { additionalDirectories: {}, close: {}, delete: {}, fork: {}, list: {}, resume: {} },
          _meta: {
            [ACPCapabilities.ChildSessionUpdates]: true,
            _aerless: { sessionRevert: true, sessionRename: true, forkDirectory: true, providers: true },
          },
        },
        authMethods: [authMethod],
        _meta: { steering: { supported: true } },
        agentInfo: { name: "Aerless Code", version: OPENCODE_VERSION },
      }
    }),
    authenticate: Effect.fnUntraced(function* (params) {
      if (params.methodId !== AuthMethodID)
        return yield* new ACPError.UnknownAuthMethodError({ methodId: params.methodId })
      return {}
    }),
    newSession: Effect.fnUntraced(function* (params) {
      const directories = yield* ACPDirectories.parse(params.cwd, params.additionalDirectories)
      const mcpServers = yield* supportedMcpServers(params.mcpServers)
      // Load first so a catalog failure leaves no session.
      yield* input.catalog.get(params.cwd)
      const created = yield* input.client.session
        .create({ location: { directory: AbsolutePath.make(params.cwd) }, ...ACPDirectories.grant(directories) })
        .pipe(Effect.catch(ACPClient.classify))
      const attachment = yield* input.sessions.attach(created, params.cwd, mcpServers)
      unprompted.add(attachment.attached.id)
      return { sessionId: attachment.attached.id, configOptions: attachment.configOptions }
    }),
    loadSession: Effect.fnUntraced(function* (params) {
      const directories = yield* ACPDirectories.parse(params.cwd, params.additionalDirectories)
      const mcpServers = yield* supportedMcpServers(params.mcpServers)
      const session = yield* getSession(params.sessionId, params.cwd)
      yield* ACPDirectories.activate(input.client, session, directories)
      const attachment = yield* input.sessions.attach(session, session.location.directory, mcpServers)
      return yield* ACPReplay.history(
        input.client,
        input.connection,
        attachment.attached,
        yield* Ref.get(input.capabilities),
      ).pipe(
        Effect.andThen(currentOptions(attachment.attached)),
        Effect.map((configOptions) => ({ configOptions })),
        Effect.onError(() => input.sessions.release(attachment.attached)),
      )
    }),
    listSessions: Effect.fnUntraced(function* (params) {
      const page = yield* input.client.session
        .list({
          ...(params.cwd !== undefined && params.cwd !== null
            ? { directory: yield* ACPDirectories.parseCwd(params.cwd) }
            : {}),
          order: "desc",
          limit: 100,
          ...(params.cursor ? { cursor: Schema.decodeSync(Session.ListCursor)(params.cursor) } : {}),
        })
        .pipe(Effect.catch(ACPClient.classify))
      return {
        sessions: page.data.map((session) => {
          const additionalDirectories = ACPDirectories.list(session)
          return {
            sessionId: session.id,
            cwd: session.location.directory,
            ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
            title: withTimestampedFallback({
              ...session,
              time: { created: DateTime.toEpochMillis(session.time.created) },
            }),
            updatedAt: DateTime.formatIso(session.time.updated),
          }
        }),
        ...(page.cursor.next ? { nextCursor: page.cursor.next } : {}),
      }
    }),
    deleteSession: Effect.fnUntraced(function* (params) {
      unprompted.delete(params.sessionId)
      yield* input.turn.cancel({ sessionId: params.sessionId })
      yield* ACPClient.decodeSessionID(params.sessionId).pipe(
        Effect.flatMap((sessionID) => input.client.session.remove({ sessionID })),
        Effect.catchTag(["ACPInvalidRequestError", "SessionNotFoundError"], () => Effect.void),
        Effect.catch(ACPClient.classify),
      )
      yield* input.sessions.detach(params.sessionId)
      return {}
    }),
    resumeSession: Effect.fnUntraced(function* (params) {
      const directories = yield* ACPDirectories.parse(params.cwd, params.additionalDirectories)
      const mcpServers = yield* supportedMcpServers(params.mcpServers)
      const session = yield* getSession(params.sessionId, params.cwd)
      yield* ACPDirectories.activate(input.client, session, directories)
      const attachment = yield* input.sessions.attach(session, session.location.directory, mcpServers)
      return { configOptions: attachment.configOptions }
    }),
    closeSession: Effect.fnUntraced(function* (params) {
      yield* input.turn.close(params.sessionId)
      yield* input.sessions.detach(params.sessionId)
      yield* discardUnprompted(params.sessionId)
      return {}
    }),
    forkSession: Effect.fnUntraced(function* (params) {
      const directories = yield* ACPDirectories.parse(params.cwd, params.additionalDirectories)
      const mcpServers = yield* supportedMcpServers(params.mcpServers)
      // `cwd` is the fork's folder, which may differ from the source's: a fork cut into its own worktree.
      const session = yield* findSession(params.sessionId)
      const copy = yield* input.client.session.fork({ sessionID: session.id }).pipe(Effect.catch(ACPClient.classify))
      const forked =
        FSUtil.resolve(params.cwd) === FSUtil.resolve(copy.location.directory)
          ? copy
          : yield* relocate(copy, params.cwd).pipe(
              Effect.onError(() => input.client.session.remove({ sessionID: copy.id }).pipe(Effect.ignore)),
            )
      // Forks inherit the source's grants; replace them with this request's.
      yield* ACPDirectories.activate(input.client, forked, directories)
      const attachment = yield* input.sessions.attach(forked, forked.location.directory, mcpServers)
      return { sessionId: attachment.attached.id, configOptions: attachment.configOptions }
    }),
    listProviders: () => providers.list(),
    connectProvider: (params) => providers.connect(params),
    disconnectProvider: (params) => providers.disconnect(params),
    renameSession: Effect.fnUntraced(function* (params) {
      const attached = yield* input.sessions.require(params.sessionId)
      const title = params.title.trim()
      if (title === "" || title.length > 200)
        return yield* new ACPError.InvalidRequestError({ message: "title must be 1 to 200 characters", field: "title" })
      yield* input.client.session
        .update({ sessionID: attached.id, title })
        .pipe(Effect.catch(ACPClient.classify))
      return {}
    }),
    revertSession: Effect.fnUntraced(function* (params) {
      const attached = yield* input.sessions.require(params.sessionId)
      const users: Array<{ readonly id: SessionMessage.ID; readonly text: string }> = []
      let cursor: string | undefined
      do {
        const page = yield* (
          cursor
            ? input.client.message.list({ sessionID: attached.id, limit: 200, cursor })
            : input.client.message.list({ sessionID: attached.id, limit: 200, order: "asc" })
        ).pipe(Effect.catch(ACPClient.classify))
        for (const message of page.data) if (message.type === "user") users.push(message)
        cursor = page.cursor.next ?? undefined
      } while (cursor)
      const target =
        params.messageId !== undefined
          ? users.find((message) => message.id === params.messageId)
          : params.fromEnd !== undefined && params.fromEnd >= 1
            ? users[users.length - params.fromEnd]
            : undefined
      if (!target)
        return yield* new ACPError.InvalidRequestError({
          message: `message not found: ${params.messageId ?? `${params.fromEnd} from the end`}`,
          field: params.messageId !== undefined ? "messageId" : "fromEnd",
        })
      if (params.expectText !== undefined && comparable(params.expectText) !== comparable(target.text))
        return yield* new ACPError.InvalidRequestError({
          message: "the message is not the one expected",
          field: "expectText",
        })
      const staged = yield* input.client.session.revert
        .stage({ sessionID: attached.id, messageID: target.id, files: params.files })
        .pipe(Effect.catch(ACPClient.classify))
      yield* input.client.session.revert.commit({ sessionID: attached.id }).pipe(Effect.catch(ACPClient.classify))
      return { messageId: target.id, text: target.text, files: (staged.files ?? []).map((file) => file.file) }
    }),
    setSessionConfigOption: Effect.fnUntraced(function* (params) {
      const attached = yield* input.sessions.require(params.sessionId)
      const value = params.value
      if (typeof value !== "string") return yield* new ACPError.InvalidConfigOptionError({ configId: params.configId })
      yield* withReload(attached, select(attached, params.configId, value))
      return { configOptions: yield* currentOptions(attached) }
    }),
    setSessionMode: Effect.fnUntraced(function* (params) {
      const attached = yield* input.sessions.require(params.sessionId)
      yield* withReload(attached, select(attached, "mode", params.modeId))
      return {}
    }),
    prompt: (params, signal) =>
      Effect.suspend(() => {
        unprompted.delete(params.sessionId)
        return input.turn.prompt(params, signal)
      }),
    steer: input.turn.steer,
    cancel: input.turn.cancel,
  }
}

const supportedMcpServers = Effect.fnUntraced(function* (servers: readonly McpServer[] = []) {
  const supported = servers.filter(
    (server): server is SupportedMcpServer => !("type" in server) || server.type === "http",
  )
  if (supported.length < servers.length)
    return yield* new ACPError.InvalidRequestError({
      message: "Only stdio and HTTP MCP servers are supported",
      field: "mcpServers",
    })
  return supported
})

export * as ACPService from "./service"
