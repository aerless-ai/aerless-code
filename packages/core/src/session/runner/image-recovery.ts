export * as SessionImageRecovery from "./image-recovery.js"

import { AIError, type LLMRequest } from "@opencode/ai/effect"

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

/** The note to show when a failed request is worth sending once more with its pictures replaced by text. */
export const note = (failure: unknown, messages: LLMRequest["messages"]) => {
  if (!(failure instanceof AIError) || failure.reason._tag !== "InvalidRequest" || !hasImages(messages)) return
  if (failure.reason.classification === "payload-too-large") return TOO_LARGE
  if (isImageRefusal(`${failure.reason.message}\n${failure.reason.body ?? ""}`)) return TEXT_ONLY
}
