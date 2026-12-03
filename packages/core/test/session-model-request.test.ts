import { describe, expect, test } from "bun:test"
import { Message, ToolMessage, ToolResultPart, Media } from "@opencode/ai/effect"
import { aerlessTitleHeader, boundImages, unsupportedParts } from "@opencode/core/session/model-request"

const capabilities = (input: string[]) => ({ tools: true, input, output: ["text"] })

describe("SessionModelRequest.unsupportedParts", () => {
  test("replaces unsupported user media with a visible error", () => {
    const messages = unsupportedParts(
      [
        Message.user([
          Message.text("Describe these files"),
          { type: "media", media: Media.base64("aGVsbG8=", "image/png"), filename: "logo.png" },
          { type: "media", media: Media.base64("JVBERg==", "application/pdf"), filename: "document.pdf" },
        ]),
      ],
      capabilities(["text"]),
    )

    expect(messages[0]?.content).toEqual([
      Message.text("Describe these files"),
      Message.text('ERROR: Cannot read "logo.png" (this model does not support image input). Inform the user.'),
      Message.text('ERROR: Cannot read "document.pdf" (this model does not support pdf input). Inform the user.'),
    ])
  })

  test("replaces unsupported media nested in tool results", () => {
    const messages = unsupportedParts(
      [
        Message.tool(
          ToolResultPart.make({
            id: "call_1",
            name: "read",
            result: {
              type: "content",
              value: [
                { type: "text", text: "Image read successfully" },
                { type: "file", uri: "data:image/png;base64,aGVsbG8=", mime: "image/png", name: "logo.png" },
              ],
            },
          }),
        ),
      ],
      capabilities(["text"]),
    )

    expect(messages[0]?.content[0]).toMatchObject({
      type: "tool-result",
      result: {
        type: "content",
        value: [
          { type: "text", text: "Image read successfully" },
          {
            type: "text",
            text: 'ERROR: Cannot read "logo.png" (this model does not support image input). Inform the user.',
          },
        ],
      },
    })
  })

  test("replaces images xAI cannot decode and keeps png, jpeg and webp", () => {
    const image = (mime: string, name: string) => ({
      type: "media" as const,
      media: Media.base64("aGVsbG8=", mime),
      filename: name,
    })
    const user = [image("image/png", "a.png"), image("image/jpeg", "b.jpg"), image("image/webp", "c.webp")]
    const messages = [
      Message.user([...user, image("image/gif", "d.gif")]),
      Message.tool(
        ToolResultPart.make({
          id: "call_1",
          name: "read",
          result: {
            type: "content",
            value: [
              { type: "text", text: "Image read successfully" },
              { type: "file", uri: "data:image/gif;base64,R0lGODlh", mime: "image/gif", name: "e.gif" },
            ],
          },
        }),
      ),
    ]
    const result = unsupportedParts(messages, capabilities(["text", "image"]), "xai")

    expect(result[0]?.content).toEqual([
      ...user,
      Message.text('ERROR: Cannot read "d.gif" (this model does not support image/gif input). Inform the user.'),
    ])
    expect(result[1]?.content[0]).toMatchObject({
      type: "tool-result",
      result: {
        type: "content",
        value: [
          { type: "text", text: "Image read successfully" },
          {
            type: "text",
            text: 'ERROR: Cannot read "e.gif" (this model does not support image/gif input). Inform the user.',
          },
        ],
      },
    })
    expect(unsupportedParts(messages, capabilities(["text", "image"]), "openai")).toEqual(messages)
  })

  test("preserves supported media", () => {
    const message = Message.user({ type: "media", media: Media.base64("aGVsbG8=", "image/png") })
    expect(unsupportedParts([message], capabilities(["text", "image"]))[0]?.content).toEqual(message.content)
  })

  test("returns the same messages when nothing is unsupported", () => {
    const messages = [
      Message.user([Message.text("hi"), { type: "media", media: Media.base64("aGVsbG8=", "image/png") }]),
      Message.assistant("hello"),
      Message.tool(
        ToolResultPart.make({
          id: "call_1",
          name: "read",
          result: {
            type: "content",
            value: [{ type: "file", uri: "data:image/png;base64,aGVsbG8=", mime: "image/png", name: "logo.png" }],
          },
        }),
      ),
    ]
    const result = unsupportedParts(messages, capabilities(["text", "image"]))
    expect(result).toHaveLength(messages.length)
    result.forEach((message, index) => expect(message).toBe(messages[index]))
  })

  test("rebuilds only messages with unsupported media", () => {
    const text = Message.user("plain")
    const supported = Message.tool(
      ToolResultPart.make({
        id: "call_1",
        name: "read",
        result: { type: "content", value: [{ type: "text", text: "no files" }] },
      }),
    )
    const tool = ToolResultPart.make({
      id: "call_2",
      name: "read",
      result: {
        type: "content",
        value: [
          { type: "text", text: "Read" },
          { type: "file", uri: "data:application/pdf;base64,JVBERg==", mime: "application/pdf" },
        ],
      },
    })
    const untouched = ToolResultPart.make({ id: "call_3", name: "read", result: "done" })
    const unsupported = Message.make({ role: "tool", content: [tool, untouched] })
    const result = unsupportedParts([text, supported, unsupported], capabilities(["text"]))

    expect(result[0]).toBe(text)
    expect(result[1]).toBe(supported)
    expect(result[2]).not.toBe(unsupported)
    expect(result[2]).toBeInstanceOf(ToolMessage)
    expect(result[2]?.content[1]).toEqual(untouched)
    expect(result[2]?.content[0]).toMatchObject({
      type: "tool-result",
      result: {
        type: "content",
        value: [
          { type: "text", text: "Read" },
          { type: "text", text: "ERROR: Cannot read pdf (this model does not support pdf input). Inform the user." },
        ],
      },
    })
    expect(tool.result).toMatchObject({
      type: "content",
      value: [
        { type: "text", text: "Read" },
        { type: "file", mime: "application/pdf" },
      ],
    })
  })
})

describe("SessionModelRequest.boundImages", () => {
  const MiB = 1024 * 1024
  const image = (name: string, mib = 1) =>
    Message.user({ type: "media", media: Media.base64("a".repeat(mib * MiB), "image/png"), filename: name })
  const removed = (messages: ReturnType<typeof boundImages>) =>
    messages.filter((message) => message.content[0]?.type === "text").length

  test("preserves images below the trigger", () => {
    const messages = [Message.user({ type: "media", media: Media.base64("aGVsbG8=", "image/png") })]
    expect(boundImages(messages)).toBe(messages)
    const five = Array.from({ length: 5 }, (_, i) => image(`${i}.png`))
    expect(boundImages(five)).toBe(five)
  })

  test("trims at the 5 MiB trigger down to 3 MiB and keeps the newest", () => {
    const history = Array.from({ length: 6 }, (_, i) => image(`${i}.png`))
    const result = boundImages(history)

    // 6 MiB passes the trigger: the oldest three go, leaving 3 MiB.
    expect(removed(result)).toBe(3)
    expect(result[2]?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("image was removed") })
    expect(result[3]).toBe(history[3])
    expect(result[5]).toBe(history[5])
  })

  test("never drops the newest image, however large", () => {
    const history = [image("old.png", 4), image("new.png", 4)]
    const result = boundImages(history)

    expect(result[0]?.content[0]).toMatchObject({ type: "text" })
    expect(result[1]).toBe(history[1])
  })

  test("honours configured limits", () => {
    const history = Array.from({ length: 4 }, (_, i) => image(`${i}.png`))

    expect(boundImages(history, { historyTriggerBytes: 10 * MiB, historyTargetBytes: 6 * MiB })).toBe(history)
    expect(removed(boundImages(history, { historyTriggerBytes: 2 * MiB, historyTargetBytes: 1 * MiB }))).toBe(2)
  })

  test("keeps the replaced prefix stable as new images arrive, so the prompt cache survives", () => {
    const history = Array.from({ length: 6 }, (_, i) => image(`${i}.png`))

    expect(removed(boundImages(history))).toBe(3)
    // The cut holds until the kept payload passes the trigger again.
    expect(removed(boundImages([...history, image("6.png")]))).toBe(3)
    expect(removed(boundImages([...history, image("6.png"), image("7.png")]))).toBe(3)
    expect(removed(boundImages([...history, image("6.png"), image("7.png"), image("8.png")]))).toBe(6)
  })

  test("replaces images nested in tool results", () => {
    const image = "a".repeat(3 * 1024 * 1024)
    const result = boundImages([
      Message.tool(
        ToolResultPart.make({
          id: "call_1",
          name: "read",
          result: {
            type: "content",
            value: [
              { type: "file", uri: `data:image/png;base64,${image}`, mime: "image/png", name: "first.png" },
              { type: "file", uri: `data:image/png;base64,${image}`, mime: "image/png", name: "second.png" },
            ],
          },
        }),
      ),
    ])

    expect(result[0]?.content[0]).toMatchObject({
      type: "tool-result",
      result: {
        type: "content",
        value: [{ type: "text" }, { type: "file", name: "second.png" }],
      },
    })
  })
})

describe("SessionModelRequest.aerlessTitleHeader", () => {
  const header = "x-aerless-session-title"
  test("sends the URI-encoded title to the aerless provider, non-ASCII included", () => {
    expect(aerlessTitleHeader({ title: "Fix Übung 日本" }, "aerless", "primary")).toEqual({
      [header]: encodeURIComponent("Fix Übung 日本"),
    })
  })
  test("cuts a long title to 80 code points without splitting a surrogate pair", () => {
    const value = aerlessTitleHeader({ title: "😀".repeat(100) }, "aerless", "primary")[header]!
    expect(decodeURIComponent(value)).toBe("😀".repeat(80))
    expect(value).toMatch(/^[\x20-\x7e]+$/)
  })
  test("sends nothing for a placeholder or empty title", () => {
    for (const title of [undefined, "", "  ", "New session - 2026-12-03T10:00:00.000Z", "Child session - 2026-12-03T10:00:00.000Z"])
      expect(aerlessTitleHeader({ title }, "aerless", "primary")).toEqual({})
  })
  test("sends nothing to another provider", () => {
    expect(aerlessTitleHeader({ title: "Secret plan" }, "openai", "primary")).toEqual({})
  })
  test("sends nothing for the title request or a child session", () => {
    expect(aerlessTitleHeader({ title: "Old name" }, "aerless", "title")).toEqual({})
    expect(aerlessTitleHeader({ title: "Helper", parentID: "ses_parent" as never }, "aerless", "primary")).toEqual({})
  })
})
