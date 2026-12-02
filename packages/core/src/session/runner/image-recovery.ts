export * as SessionImageRecovery from "./image-recovery.js"

import { AIError, type LLMRequest } from "@opencode/ai/effect"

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

export const TOO_LARGE = "The request was too large, so the pictures were left out and it was sent again as text."

/** The note to show when a failed request is worth sending once more with its pictures replaced by text. */
export const note = (failure: unknown, messages: LLMRequest["messages"]) => {
  if (!(failure instanceof AIError) || failure.reason._tag !== "InvalidRequest" || !hasImages(messages)) return
  if (failure.reason.classification === "payload-too-large") return TOO_LARGE
}
