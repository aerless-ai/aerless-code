import { describe, expect, test } from "bun:test"
import { rpcError, startWire } from "./wire-fixture"

const SECRET = "sk-test-secret-1234"

describe("acp _aerless/providers over the wire", () => {
  test("initialize advertises the extension", async () => {
    await using acp = await startWire()
    const initialized = await acp.initialize()
    expect(initialized.agentCapabilities?._meta).toMatchObject({ _aerless: { providers: true } })
  })

  test("lists connectable providers, popular first, without the agent's own or MCP ones", async () => {
    await using acp = await startWire()
    await acp.initialize()
    const list = (await acp.requestExt("_aerless/providers/list", {})) as Array<Record<string, unknown>>
    expect(list.map((item) => item.id)).toEqual(["openai", "acme", "zeta"])
    expect(list[0]).toEqual({
      id: "openai",
      name: "OpenAI",
      authKinds: ["key", "oauth"],
      connected: false,
      modelCount: 0,
    })
  })

  test("the first list on a cold location waits for the catalog plugins instead of answering []", async () => {
    await using acp = await startWire()
    const plugins = acp.server.catalog.plugins.splice(0)
    const integrations = acp.server.integrations.splice(0)
    await acp.initialize()
    void Bun.sleep(200).then(() => {
      acp.server.integrations.push(...integrations)
      acp.server.catalog.plugins.push(...plugins)
    })
    const list = (await acp.requestExt("_aerless/providers/list", {})) as Array<{ id: string }>
    expect(list.map((item) => item.id)).toEqual(["openai", "acme", "zeta"])
  })

  test("saves the key through the credential store and returns the provider's models", async () => {
    await using acp = await startWire()
    await acp.initialize()
    const models = await acp.requestExt("_aerless/providers/connect", { providerId: "zeta", apiKey: ` ${SECRET} ` })
    expect(models).toEqual([{ id: "zeta/zeta-1", name: "Zeta One", context: 100_000 }])
    expect(acp.server.savedKeys).toEqual([{ integrationID: "zeta", key: SECRET }])
    const list = (await acp.requestExt("_aerless/providers/list", {})) as Array<{
      id: string
      connected: boolean
      modelCount: number
    }>
    expect(list.find((item) => item.id === "zeta")).toMatchObject({ connected: true, modelCount: 1 })
  })

  test("refuses unknown providers, the agent's own, MCP ones and ones that need more than a key", async () => {
    await using acp = await startWire()
    await acp.initialize()
    for (const providerId of ["nope", "aerless", "linear"]) {
      expect(
        await rpcError(acp.requestExt("_aerless/providers/connect", { providerId, apiKey: SECRET })),
      ).toMatchObject({
        code: -32602,
        data: { field: "providerId" },
      })
    }
    expect(
      await rpcError(acp.requestExt("_aerless/providers/connect", { providerId: "acme", apiKey: SECRET })),
    ).toMatchObject({
      data: { field: "providerId" },
    })
    expect(
      await rpcError(acp.requestExt("_aerless/providers/connect", { providerId: "zeta", apiKey: "  " })),
    ).toMatchObject({
      data: { field: "apiKey" },
    })
    expect(acp.server.savedKeys).toEqual([])
  })

  test("a bad request never echoes the key", async () => {
    await using acp = await startWire()
    await acp.initialize()
    const error = await rpcError(acp.requestExt("_aerless/providers/connect", { providerId: 7, apiKey: SECRET }))
    expect(JSON.stringify(error)).not.toContain(SECRET)
  })

  test("disconnect removes the stored credential", async () => {
    await using acp = await startWire()
    await acp.initialize()
    await acp.requestExt("_aerless/providers/connect", { providerId: "zeta", apiKey: SECRET })
    await acp.requestExt("_aerless/providers/disconnect", { providerId: "zeta" })
    expect(acp.server.removedCredentials).toEqual(["cred_1"])
    expect(await rpcError(acp.requestExt("_aerless/providers/disconnect", { providerId: "openai" }))).toMatchObject({
      data: { field: "providerId" },
    })
  })
})
