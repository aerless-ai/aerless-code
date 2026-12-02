export * as SessionImageRecovery from "./image-recovery.js"

import { AIError, type LLMRequest } from "@opencode/ai/effect"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { Option, Schema } from "effect"

// What providers and the Aerless gateway say when they refuse pictures in a request.
const REFUSALS = [
  /does not accept images/i,
  /image input is not available/i,
  /does not support (?:images\b|image input)/i,
  /image input is not supported/i,
]

export const isImageRefusal = (text: string) => REFUSALS.some((pattern) => pattern.test(text))

const hasImages = (messages: LLMRequest["messages"]) =>
  messages.some((message) =>
    message.content.some((part) =>
      part.type === "media"
        ? part.media.mediaType.toLowerCase().startsWith("image/")
        : part.type === "tool-result" &&
          part.result.type === "content" &&
          part.result.value.some((item) => item.type === "file" && item.mime.toLowerCase().startsWith("image/")),
    ),
  )

export const TEXT_ONLY = "This model reads text only, so the pictures were left out and the request was sent again."
export const TOO_LARGE = "The request was too large, so the pictures were left out and it was sent again as text."

export type Reason = "too-large" | "text-only"
export const NOTES: Record<Reason, string> = { "text-only": TEXT_ONLY, "too-large": TOO_LARGE }

/** Why a failed request is worth sending once more with its pictures replaced by text. */
export const reason = (failure: unknown, messages: LLMRequest["messages"]): Reason | undefined => {
  if (!(failure instanceof AIError) || failure.reason._tag !== "InvalidRequest" || !hasImages(messages)) return
  if (failure.reason.classification === "payload-too-large") return "too-large"
  if (isImageRefusal(`${failure.reason.message}\n${failure.reason.body ?? ""}`)) return "text-only"
}

/** The newest stored message in a request; message IDs only grow. */
export const lastID = (messages: LLMRequest["messages"]) => messages.findLast((message) => message.id)?.id

/**
 * What a session learned from a recovery, kept in its metadata so every later request starts as the resend did:
 * `textOnly` is the model that refuses pictures; `omitThrough` is the newest message whose pictures made a request too large.
 */
const KEY = "aerless/images"
const Memory = Schema.Struct({
  textOnly: Schema.optional(Schema.Struct({ providerID: Schema.String, id: Schema.String })),
  omitThrough: Schema.optional(Schema.String),
})
export type Memory = typeof Memory.Type
const decode = Schema.decodeUnknownOption(Memory)

export const recall = (metadata: Session.Metadata | undefined): Memory | undefined =>
  Option.getOrUndefined(decode(metadata?.[KEY]))

/** The memory as it applies to this model: another model may read pictures, so its refusal is forgotten. */
export const forModel = (memory: Memory | undefined, model: Model.Ref): Memory | undefined => {
  if (!memory?.textOnly || (memory.textOnly.providerID === model.providerID && memory.textOnly.id === model.id))
    return memory
  const { textOnly: _, ...rest } = memory
  return rest.omitThrough === undefined ? undefined : rest
}

export const learn = (
  memory: Memory | undefined,
  recovery: { readonly reason: Reason; readonly through?: string },
  model: Model.Ref,
): Memory =>
  recovery.reason === "text-only"
    ? { ...memory, textOnly: { providerID: model.providerID, id: model.id } }
    : { ...memory, ...(recovery.through === undefined ? {} : { omitThrough: recovery.through }) }

export const store = (metadata: Session.Metadata | undefined, memory: Memory | undefined): Session.Metadata => {
  const { [KEY]: _, ...rest } = metadata ?? {}
  return memory === undefined ? rest : { ...rest, [KEY]: memory }
}
