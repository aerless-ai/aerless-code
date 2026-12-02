import { describe, expect, test } from "bun:test"
import { assistantMessage, rpcError, startSession, startWire } from "./wire-fixture"

const history = [
  { id: "msg_1", type: "user" as const, text: "first", time: { created: 1 } },
  assistantMessage("msg_a1"),
  { id: "msg_2", type: "user" as const, text: "second", time: { created: 3 } },
  assistantMessage("msg_a2"),
  { id: "msg_3", type: "user" as const, text: "third", time: { created: 5 } },
]
const seed = (acp: Awaited<ReturnType<typeof startSession>>) => acp.server.messages.set(acp.sessionId, history as never)
const ids = (acp: Awaited<ReturnType<typeof startSession>>) =>
  (acp.server.messages.get(acp.sessionId) ?? []).map((message) => message.id)

describe("acp _aerless/session/revert over the wire", () => {
  test("initialize advertises the extension", async () => {
    await using acp = await startWire()
    const initialized = await acp.initialize()
    expect(initialized.agentCapabilities?._meta).toMatchObject({ _aerless: { sessionRevert: true } })
  })

  test("reverts an idle session to a message by id, putting files back by default", async () => {
    await using acp = await startSession()
    seed(acp)

    const reply = await acp.requestExt("_aerless/session/revert", { sessionId: acp.sessionId, messageId: "msg_2" })

    expect(reply).toEqual({ messageId: "msg_2", text: "second", files: ["notes.md"] })
    expect(acp.server.reverts).toEqual([{ sessionID: acp.sessionId, messageID: "msg_2" }])
    expect(ids(acp)).toEqual(["msg_1", "msg_a1"])
  })

  test("names the message from the end, and can leave files alone", async () => {
    await using acp = await startSession()
    seed(acp)

    const reply = await acp.requestExt("_aerless/session/revert", {
      sessionId: acp.sessionId,
      fromEnd: 3,
      files: false,
    })

    expect(reply).toMatchObject({ messageId: "msg_1", text: "first" })
    expect(acp.server.reverts).toEqual([{ sessionID: acp.sessionId, messageID: "msg_1", files: false }])
    expect(ids(acp)).toEqual([])
  })

  test("reverts after a cancelled turn, because the session is idle again", async () => {
    await using acp = await startSession({ onPrompt: () => [] })
    const prompt = acp.prompt(acp.sessionId, "hello")
    await acp.until(() => acp.server.submissions.length === 1, "prompt submission")
    await acp.notify("session/cancel", { sessionId: acp.sessionId })
    expect((await prompt).stopReason).toBe("cancelled")
    seed(acp)

    const reply = await acp.requestExt("_aerless/session/revert", { sessionId: acp.sessionId, fromEnd: 1 })

    expect(reply).toMatchObject({ messageId: "msg_3", text: "third" })
    expect(ids(acp)).toEqual(["msg_1", "msg_a1", "msg_2", "msg_a2"])
  })

  test("is refused with the busy error while a turn runs, and changes nothing", async () => {
    await using acp = await startSession({ onPrompt: () => [] })
    seed(acp)
    const prompt = acp.prompt(acp.sessionId, "hello")
    await acp.until(() => acp.server.submissions.length === 1, "prompt submission")
    acp.server.active.add(acp.sessionId)

    expect(
      await rpcError(acp.requestExt("_aerless/session/revert", { sessionId: acp.sessionId, messageId: "msg_2" })),
    ).toMatchObject({ data: { errorName: "SessionBusy", sessionId: acp.sessionId } })
    expect(ids(acp)).toHaveLength(5)

    acp.server.active.delete(acp.sessionId)
    await acp.notify("session/cancel", { sessionId: acp.sessionId })
    await prompt
  })

  test("rejects an unknown message and a request that names the message twice or not at all", async () => {
    await using acp = await startSession()
    seed(acp)

    expect(
      await rpcError(acp.requestExt("_aerless/session/revert", { sessionId: acp.sessionId, messageId: "msg_nope" })),
    ).toMatchObject({ code: -32602, data: { field: "messageId" } })
    expect(
      await rpcError(acp.requestExt("_aerless/session/revert", { sessionId: acp.sessionId, fromEnd: 9 })),
    ).toMatchObject({ code: -32602, data: { field: "fromEnd" } })
    expect(
      await rpcError(
        acp.requestExt("_aerless/session/revert", { sessionId: acp.sessionId, messageId: "msg_1", fromEnd: 1 }),
      ),
    ).toMatchObject({ code: -32602 })
    expect(await rpcError(acp.requestExt("_aerless/session/revert", { sessionId: acp.sessionId }))).toMatchObject({
      code: -32602,
    })
    expect(acp.server.reverts).toEqual([])
  })

  test("reverts when the expected text matches after trimming and collapsing whitespace", async () => {
    await using acp = await startSession()
    seed(acp)

    const reply = await acp.requestExt("_aerless/session/revert", {
      sessionId: acp.sessionId,
      fromEnd: 2,
      expectText: "\n  second  ",
    })

    expect(reply).toMatchObject({ messageId: "msg_2", text: "second" })
    expect(ids(acp)).toEqual(["msg_1", "msg_a1"])
  })

  test("compares only the first 200 characters", async () => {
    await using acp = await startSession()
    const long = "x".repeat(200)
    acp.server.messages.set(acp.sessionId, [
      { id: "msg_1", type: "user", text: `${long} pasted tail`, time: { created: 1 } },
    ] as never)

    await acp.requestExt("_aerless/session/revert", { sessionId: acp.sessionId, fromEnd: 1, expectText: long })

    expect(ids(acp)).toEqual([])
  })

  test("reverts nothing and refuses when the expected text differs", async () => {
    await using acp = await startSession()
    seed(acp)

    for (const target of [{ messageId: "msg_2" }, { fromEnd: 2 }]) {
      expect(
        await rpcError(
          acp.requestExt("_aerless/session/revert", { sessionId: acp.sessionId, ...target, expectText: "other" }),
        ),
      ).toMatchObject({ code: -32602, data: { field: "expectText" } })
    }
    expect(acp.server.reverts).toEqual([])
    expect(ids(acp)).toEqual(["msg_1", "msg_a1", "msg_2", "msg_a2", "msg_3"])
  })
})
