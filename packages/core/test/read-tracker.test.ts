import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { FileAccess } from "@opencode/core/file-access"
import { ReadTracker } from "@opencode/core/tool/read-tracker"

// Only the fields the tracker uses: the environment's id and stat, and the absolute path.
const fakeTarget = (info: { mtimeMs: number; size: number }) =>
  ({
    absolute: "/repo/a.ts",
    environment: { id: "test", files: { stat: () => Effect.succeed({ type: "file", ...info }) } },
  }) as unknown as FileAccess.Target

describe("ReadTracker", () => {
  test("needs a read first, then a fresh read after the file changes", async () => {
    const disk = { mtimeMs: 1, size: 10 }
    const target = fakeTarget(disk)
    const check = () => Effect.runPromise(ReadTracker.check("ses_tracker", target, "a.ts", "edit"))
    expect(await check()).toBe("You have not read a.ts in this session. Call read on it first, then edit it.")
    await Effect.runPromise(ReadTracker.record("ses_tracker", target))
    expect(await check()).toBeUndefined()
    disk.mtimeMs = 2
    expect(await check()).toBe("a.ts changed on disk since you last read it. Call read on it again, then retry.")
  })
})
