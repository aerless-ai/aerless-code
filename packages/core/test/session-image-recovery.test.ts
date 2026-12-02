import { describe, expect, test } from "bun:test"
import { AIError, InvalidRequestError, Media, Message } from "@opencode/ai/effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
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

describe("SessionImageRecovery.reason", () => {
  test("names a too large request and an image refusal", () => {
    expect(SessionImageRecovery.reason(rejected("Too large", "payload-too-large"), picture)).toBe("too-large")
    expect(SessionImageRecovery.reason(rejected("does not accept images"), picture)).toBe("text-only")
  })

  test("stays quiet without pictures or for other failures", () => {
    expect(
      SessionImageRecovery.reason(rejected("Too large", "payload-too-large"), [Message.user("hi")]),
    ).toBeUndefined()
    expect(SessionImageRecovery.reason(rejected("Invalid request"), picture)).toBeUndefined()
    expect(SessionImageRecovery.reason(new Error("does not accept images"), picture)).toBeUndefined()
  })
})

describe("SessionImageRecovery memory", () => {
  const model = { providerID: Provider.ID.make("p"), id: Model.ID.make("m"), variant: Model.VariantID.make("default") }
  const other = { ...model, id: Model.ID.make("n") }

  test("survives a round trip through the session metadata and keeps other keys", () => {
    const memory = SessionImageRecovery.learn(
      SessionImageRecovery.learn(undefined, { reason: "text-only" }, model),
      { reason: "too-large", through: "msg_5" },
      model,
    )
    const metadata = SessionImageRecovery.store({ other: 1 }, memory)
    expect(metadata.other).toBe(1)
    expect(SessionImageRecovery.recall(JSON.parse(JSON.stringify(metadata)))).toEqual({
      textOnly: { providerID: "p", id: "m" },
      omitThrough: "msg_5",
    })
    expect(SessionImageRecovery.store(metadata, undefined)).toEqual({ other: 1 })
  })

  test("another model forgets the refusal but not the pictures that were too large", () => {
    const memory = { textOnly: { providerID: "p", id: "m" }, omitThrough: "msg_5" }
    expect(SessionImageRecovery.forModel(memory, model)).toBe(memory)
    expect(SessionImageRecovery.forModel(memory, other)).toEqual({ omitThrough: "msg_5" })
    expect(SessionImageRecovery.forModel({ textOnly: memory.textOnly }, other)).toBeUndefined()
  })
})
