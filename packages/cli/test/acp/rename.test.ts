import { describe, expect, test } from "bun:test"
import { rpcError, startSession, startWire } from "./wire-fixture"

describe("acp _aerless/session/rename over the wire", () => {
  test("initialize advertises the extension", async () => {
    await using acp = await startWire()
    const initialized = await acp.initialize()
    expect(initialized.agentCapabilities?._meta).toMatchObject({ _aerless: { sessionRename: true } })
  })

  test("stores the trimmed title on the session", async () => {
    await using acp = await startSession()
    expect(await acp.requestExt("_aerless/session/rename", { sessionId: acp.sessionId, title: "  Fix login  " })).toEqual(
      {},
    )
    expect(acp.server.sessions.get(acp.sessionId)?.title).toBe("Fix login")
  })

  test("rejects an unknown session, an empty title and one over 200 characters, and changes nothing", async () => {
    await using acp = await startSession()
    const before = acp.server.sessions.get(acp.sessionId)?.title
    await rpcError(acp.requestExt("_aerless/session/rename", { sessionId: "ses_nope", title: "x" }))
    await rpcError(acp.requestExt("_aerless/session/rename", { sessionId: acp.sessionId, title: "   " }))
    await rpcError(acp.requestExt("_aerless/session/rename", { sessionId: acp.sessionId, title: "x".repeat(201) }))
    expect(acp.server.sessions.get(acp.sessionId)?.title).toBe(before)
  })
})
