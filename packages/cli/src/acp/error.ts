import { RequestError } from "@agentclientprotocol/sdk"
import { Schema } from "effect"

export class SessionNotFoundError extends Schema.TaggedError<SessionNotFoundError>()("ACPSessionNotFoundError", {
  sessionId: Schema.String,
}) {}

export class SessionDirectoryMismatchError extends Schema.TaggedError<SessionDirectoryMismatchError>()(
  "ACPSessionDirectoryMismatchError",
  { sessionId: Schema.String, cwd: Schema.String },
) {}

export class InvalidConfigOptionError extends Schema.TaggedError<InvalidConfigOptionError>()(
  "ACPInvalidConfigOptionError",
  { configId: Schema.String },
) {}

export class InvalidModelError extends Schema.TaggedError<InvalidModelError>()("ACPInvalidModelError", {
  modelId: Schema.String,
  providerId: Schema.optional(Schema.String),
}) {}

export class InvalidEffortError extends Schema.TaggedError<InvalidEffortError>()("ACPInvalidEffortError", {
  effort: Schema.String,
}) {}

export class InvalidModeError extends Schema.TaggedError<InvalidModeError>()("ACPInvalidModeError", {
  mode: Schema.String,
}) {}

export class InvalidAdditionalDirectoryError extends Schema.TaggedError<InvalidAdditionalDirectoryError>()(
  "ACPInvalidAdditionalDirectoryError",
  { directory: Schema.String },
) {}

export class SessionBusyError extends Schema.TaggedError<SessionBusyError>()("ACPSessionBusyError", {
  sessionId: Schema.String,
}) {}

// What the gateway said about a refused model call, handed to the client as fields of the error's data.
const RefusalFields = {
  /** HTTP status of the refused model call. */
  status: Schema.optional(Schema.Int),
  /** The gateway's `error.code`, such as `plan_limit`, `key_limit`, `minor_safety` or `invalid_api_key`. */
  code: Schema.optional(Schema.String),
  /** Which plan allowance a `plan_limit` names: `window`, `week` or `plan`. */
  period: Schema.optional(Schema.String),
  /** Whether the gateway charged for the refused request. */
  charged: Schema.optional(Schema.Boolean),
  /** What the gateway suggests next: `add_credit`, `wait`, `retry` or `none`. */
  action: Schema.optional(Schema.String),
}

/** A provider that wants a credential; a refused model call keeps its status, code and the server's words. */
export class AuthRequiredError extends Schema.TaggedError<AuthRequiredError>()("ACPAuthRequiredError", {
  safeMessage: Schema.optional(Schema.String),
  errorName: Schema.optional(Schema.String),
  ...RefusalFields,
}) {}

export class UnknownAuthMethodError extends Schema.TaggedError<UnknownAuthMethodError>()("ACPUnknownAuthMethodError", {
  methodId: Schema.String,
}) {}

export class InvalidRequestError extends Schema.TaggedError<InvalidRequestError>()("ACPInvalidRequestError", {
  message: Schema.String,
  field: Schema.optional(Schema.String),
}) {}

export class ServiceFailureError extends Schema.TaggedError<ServiceFailureError>()("ACPServiceFailureError", {
  safeMessage: Schema.String,
  service: Schema.optional(Schema.String),
  errorName: Schema.optional(Schema.String),
  ...RefusalFields,
  /** How long the provider asked to wait, in milliseconds. */
  retryAfterMs: Schema.optional(Schema.Int),
  /** When a gateway allowance resets, in epoch milliseconds. */
  resetsAt: Schema.optional(Schema.Int),
  /** Why the gateway refused, and which plan lane it applies to. */
  limitReason: Schema.optional(Schema.String),
  limitLane: Schema.optional(Schema.String),
}) {}

export class ServerUnavailableError extends Schema.TaggedError<ServerUnavailableError>()(
  "ACPServerUnavailableError",
  {},
) {}

export class CatalogNotReadyError extends Schema.TaggedError<CatalogNotReadyError>()("ACPCatalogNotReadyError", {
  reason: Schema.Literals(["models", "agents"]),
}) {
  override get message() {
    return this.reason === "models" ? "No models are available" : "No primary agents are available"
  }
}

export class CatalogLoadError extends Schema.TaggedError<CatalogLoadError>()("ACPCatalogLoadError", {
  cause: Schema.Defect(),
}) {}

export type CatalogError = CatalogNotReadyError | CatalogLoadError

export type Error =
  | SessionNotFoundError
  | SessionDirectoryMismatchError
  | SessionBusyError
  | InvalidConfigOptionError
  | InvalidModelError
  | InvalidEffortError
  | InvalidModeError
  | InvalidAdditionalDirectoryError
  | AuthRequiredError
  | UnknownAuthMethodError
  | InvalidRequestError
  | ServiceFailureError
  | ServerUnavailableError

export type Failure = Error | RequestError | CatalogError

export function toRequestError(error: Error): RequestError {
  switch (error._tag) {
    case "ACPSessionNotFoundError":
      return RequestError.invalidParams({ sessionId: error.sessionId }, `session not found: ${error.sessionId}`)
    case "ACPSessionDirectoryMismatchError":
      return RequestError.invalidParams(
        { sessionId: error.sessionId, cwd: error.cwd },
        `session ${error.sessionId} does not belong to cwd: ${error.cwd}`,
      )
    case "ACPSessionBusyError":
      return RequestError.internalError(
        { errorName: "SessionBusy", sessionId: error.sessionId },
        `session is busy: ${error.sessionId}`,
      )
    case "ACPInvalidConfigOptionError":
      return RequestError.invalidParams({ configId: error.configId }, `unknown config option: ${error.configId}`)
    case "ACPInvalidModelError":
      return RequestError.invalidParams(
        { providerId: error.providerId, modelId: error.modelId },
        `model not found: ${error.modelId}`,
      )
    case "ACPInvalidEffortError":
      return RequestError.invalidParams({ effort: error.effort }, `effort not found: ${error.effort}`)
    case "ACPInvalidModeError":
      return RequestError.invalidParams({ mode: error.mode }, `mode not found: ${error.mode}`)
    case "ACPInvalidAdditionalDirectoryError":
      return RequestError.invalidParams(
        { additionalDirectory: error.directory },
        `additional directory must be an absolute path without glob characters: ${error.directory}`,
      )
    case "ACPAuthRequiredError":
      return RequestError.authRequired(
        {
          ...(error.errorName ? { errorName: error.errorName } : {}),
          ...refusalData(error),
        },
        error.safeMessage || "provider authentication required",
      )
    case "ACPUnknownAuthMethodError":
      return RequestError.invalidParams({ methodId: error.methodId }, `unknown auth method: ${error.methodId}`)
    case "ACPInvalidRequestError":
      return RequestError.invalidParams(error.field ? { field: error.field } : {}, error.message)
    case "ACPServiceFailureError":
      return RequestError.internalError(
        {
          ...(error.service ? { service: error.service } : {}),
          ...(error.errorName ? { errorName: error.errorName } : {}),
          ...refusalData(error),
          ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
          ...(error.resetsAt === undefined ? {} : { resetsAt: error.resetsAt }),
          ...(error.limitReason ? { limitReason: error.limitReason } : {}),
          ...(error.limitLane ? { limitLane: error.limitLane } : {}),
        },
        error.safeMessage,
      )
    case "ACPServerUnavailableError":
      return RequestError.internalError({ errorName: "ServerUnavailable" }, "Aerless Code server is unavailable")
  }
  const exhaustive: never = error
  return exhaustive
}

function refusalData(error: AuthRequiredError | ServiceFailureError) {
  return {
    ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.code ? { code: error.code } : {}),
    ...(error.period ? { period: error.period } : {}),
    ...(error.charged === undefined ? {} : { charged: error.charged }),
    ...(error.action ? { action: error.action } : {}),
  }
}

export function fromUnknown(error: unknown) {
  const errorName = error instanceof Error ? error.name : undefined
  return new ServiceFailureError({ safeMessage: "Internal service failure", errorName })
}

export * as ACPError from "./error"
