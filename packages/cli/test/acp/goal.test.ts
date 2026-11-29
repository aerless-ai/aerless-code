import { describe, expect, test } from "bun:test"
import { delivered, goalChanged, interrupted, startWire, succeeded, textDelta, type WireOptions } from "./wire-fixture"

const goal = (overrides: Record<string, unknown> = {}) => ({
  id: "goal_1",
  objective: "ship it",
  status: "active",
  rounds: 0,
  maxRounds: 50,
  boot: "boot_1",
  updatedAt: 1,
  ...overrides,
})

const goalMeta = (acp: { updates: ReadonlyArray<{ update: { sessionUpdate: string; _meta?: unknown } }> }) =>
  acp.updates.flatMap((item) =>
    item.update.sessionUpdate === "session_info_update" && item.update._meta ? [item.update._meta] : [],
  )

// The session reads the catalog when it attaches, so the goal command is added before the session exists.
async function startGoal(options: WireOptions = {}) {
  const wire = await startWire(options)
  wire.server.catalog.commands = [{ name: "goal", description: "keep working until an objective is met" }]
  await wire.initialize()
  const session = await wire.newSession()
  return Object.assign(wire, { sessionId: session.sessionId })
}

describe("acp goal turns over the wire", () => {
  test("keeps /goal's prompt open and streams the goal's rounds until it is met", async () => {
    const release = Promise.withResolvers<void>()
    await using acp = await startGoal({
      onCommand: async ({ sessionID }) => {
        // The command returns once the goal is armed; its rounds then run with the prompt still open.
        await release.promise
        return [
          goalChanged(sessionID, goal()),
          delivered(sessionID, "msg_kickoff"),
          textDelta(sessionID, "msg_round_1", "round one"),
          goalChanged(sessionID, goal({ rounds: 1, reason: "keep going" })),
          textDelta(sessionID, "msg_round_2", "round two"),
          goalChanged(sessionID, goal({ rounds: 1, status: "complete", reason: "met", boot: "boot_1" })),
          succeeded(sessionID),
        ]
      },
    })

    const settled = { value: false }
    const prompt = acp.prompt(acp.sessionId, "/goal ship it")
    void prompt.finally(() => {
      settled.value = true
    })
    await acp.until(() => acp.server.submissions.length === 1, "the command submission")
    expect(settled.value).toBe(false)
    release.resolve()

    expect((await prompt).stopReason).toBe("end_turn")
    expect(acp.server.submissions).toEqual([
      { kind: "command", sessionID: acp.sessionId, name: "goal", text: "ship it", files: [], delivery: "steer" },
    ])
    expect(
      acp.updates.flatMap((item) =>
        item.update.sessionUpdate === "agent_message_chunk" && item.update.content.type === "text"
          ? [item.update.content.text]
          : [],
      ),
    ).toEqual(["round one", "round two"])
    // The goal's state is a session_info_update's `_meta`, without the server's boot ID.
    expect(goalMeta(acp)).toEqual([
      {
        "opencode/goal": {
          id: "goal_1",
          objective: "ship it",
          status: "active",
          rounds: 0,
          maxRounds: 50,
          updatedAt: 1,
        },
      },
      {
        "opencode/goal": {
          id: "goal_1",
          objective: "ship it",
          status: "active",
          reason: "keep going",
          rounds: 1,
          maxRounds: 50,
          updatedAt: 1,
        },
      },
      {
        "opencode/goal": {
          id: "goal_1",
          objective: "ship it",
          status: "complete",
          reason: "met",
          rounds: 1,
          maxRounds: 50,
          updatedAt: 1,
        },
      },
    ])
  })

  test("follows /goal resume the same way", async () => {
    await using acp = await startGoal({
      onCommand: ({ sessionID }) => [
        goalChanged(sessionID, goal({ rounds: 1 })),
        delivered(sessionID, "msg_resume"),
        textDelta(sessionID, "msg_round", "resumed"),
        succeeded(sessionID),
      ],
    })

    expect((await acp.prompt(acp.sessionId, "/goal resume")).stopReason).toBe("end_turn")
    expect(acp.updates.some((item) => JSON.stringify(item.update).includes("resumed"))).toBe(true)
    expect(goalMeta(acp)).toHaveLength(1)
  })

  test("stops the goal's execution when the prompt is cancelled", async () => {
    await using acp = await startGoal({
      onCommand: ({ sessionID }) => [
        goalChanged(sessionID, goal()),
        delivered(sessionID, "msg_kickoff"),
        textDelta(sessionID, "msg_round_1", "working"),
      ],
      onInterrupt: ({ sessionID }) => [
        goalChanged(sessionID, goal({ status: "paused", reason: "Stopped by the user" })),
        interrupted(sessionID),
      ],
    })

    const prompt = acp.prompt(acp.sessionId, "/goal ship it")
    await acp.waitForUpdate((item) => item.update.sessionUpdate === "agent_message_chunk", "the first round")
    await acp.notify("session/cancel", { sessionId: acp.sessionId })

    expect((await prompt).stopReason).toBe("cancelled")
    expect(acp.server.interrupts).toEqual([acp.sessionId])
    expect(JSON.stringify(goalMeta(acp).at(-1))).toContain('"status":"paused"')
  })

  test("answers /goal pause and /goal clear at once with the goal's state", async () => {
    const goals: Record<string, ReturnType<typeof goal> | null> = {
      "/goal pause": goal({ status: "paused", reason: "Paused by the user" }),
      "/goal clear": null,
    }
    const current = { text: "" }
    await using acp = await startGoal({
      fetch: (request) =>
        request.path === "/api/rpc/opencode.goal/get" ? Response.json({ output: goals[current.text] }) : undefined,
    })

    for (const text of ["/goal pause", "/goal clear"]) {
      current.text = text
      expect((await acp.prompt(acp.sessionId, text)).stopReason).toBe("end_turn")
    }
    expect(acp.server.submissions.map((item) => (item.kind === "command" ? item.text : item.kind))).toEqual([
      "pause",
      "clear",
    ])
    expect(goalMeta(acp)).toEqual([
      {
        "opencode/goal": {
          id: "goal_1",
          objective: "ship it",
          status: "paused",
          reason: "Paused by the user",
          rounds: 0,
          maxRounds: 50,
          updatedAt: 1,
        },
      },
      { "opencode/goal": null },
    ])
  })
})
