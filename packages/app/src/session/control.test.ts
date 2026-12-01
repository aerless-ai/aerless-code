import { describe, expect, test } from "bun:test"
import { shouldRefreshOnControlEvent } from "./control"

describe("shouldRefreshOnControlEvent", () => {
  // A viewer's presence call publishes a heartbeat; refreshing on it would call presence again.
  test("ignores presence heartbeats for this session", () => {
    expect(shouldRefreshOnControlEvent({ data: { sessionID: "ses_1", action: "heartbeat" } }, "ses_1")).toBe(false)
  })

  test("refreshes at once on a takeover or release", () => {
    expect(shouldRefreshOnControlEvent({ data: { sessionID: "ses_1", action: "takeover" } }, "ses_1")).toBe(true)
    expect(shouldRefreshOnControlEvent({ data: { sessionID: "ses_1", action: "release" } }, "ses_1")).toBe(true)
  })

  test("ignores another session's control events", () => {
    expect(shouldRefreshOnControlEvent({ data: { sessionID: "ses_2", action: "takeover" } }, "ses_1")).toBe(false)
  })
})
