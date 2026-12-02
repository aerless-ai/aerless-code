import { describe, expect, test } from "bun:test"
import { AIError, InvalidRequestError, Media, Message } from "@opencode/ai/effect"
import { SessionImageRecovery } from "@opencode/core/session/runner/image-recovery"

const picture = [Message.user({ type: "media", media: Media.base64("aGVsbG8=", "image/png") })]
const rejected = (message: string, classification?: "payload-too-large") =>
  new AIError({ reason: new InvalidRequestError({ message, classification }) })

describe("SessionImageRecovery.isImageRefusal", () => {
  for (const phrase of [
    "The model 'aerless/auto' does not accept images.",
    "Image input is not available. Send text content only (content parts of type image_url are not accepted).",
    "The model does not support images",
    "This model does not support image input",
    "Image input is not supported by this model",
  ])
    test(`matches: ${phrase.slice(0, 40)}`, () => expect(SessionImageRecovery.isImageRefusal(phrase)).toBe(true))

  for (const phrase of [
    "Unsupported parameter: temperature",
    "The model does not support image generation",
    "Invalid image URL",
  ])
    test(`ignores: ${phrase}`, () => expect(SessionImageRecovery.isImageRefusal(phrase)).toBe(false))
})

describe("SessionImageRecovery.note", () => {
  test("explains a too large request and an image refusal", () => {
    expect(SessionImageRecovery.note(rejected("Too large", "payload-too-large"), picture)).toBe(
      SessionImageRecovery.TOO_LARGE,
    )
    expect(SessionImageRecovery.note(rejected("does not accept images"), picture)).toBe(SessionImageRecovery.TEXT_ONLY)
  })

  test("stays quiet without pictures or for other failures", () => {
    expect(SessionImageRecovery.note(rejected("Too large", "payload-too-large"), [Message.user("hi")])).toBeUndefined()
    expect(SessionImageRecovery.note(rejected("Invalid request"), picture)).toBeUndefined()
    expect(SessionImageRecovery.note(new Error("does not accept images"), picture)).toBeUndefined()
  })
})
