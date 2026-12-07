export * as ReadTracker from "./read-tracker.js"

import { Effect } from "effect"
import type { FileAccess } from "../file-access.js"

/**
 * Which files each session has read, and how they looked on disk then (mtime and size). Edit and write use it to
 * refuse changes to a file the model has not seen, or one that changed on disk since it was read, with an error that
 * says what to do next. In memory only: after a restart the model reads the file again before editing it.
 */

type Seen = { readonly mtimeMs: number; readonly size: number }

const MAX_SESSIONS = 200
const sessions = new Map<string, Map<string, Seen>>()

/** On by default. Tests of other edit behavior turn it off. */
export let enabled = true
export const setEnabled = (value: boolean) => {
  enabled = value
}

const key = (target: FileAccess.Target) => `${target.environment.id}\0${target.absolute}`

const stat = (target: FileAccess.Target) =>
  target.environment.files.stat(target.absolute).pipe(
    Effect.map((info): Seen | undefined => (info.type === "file" ? { mtimeMs: info.mtimeMs, size: info.size } : undefined)),
    Effect.orElseSucceed(() => undefined),
  )

/** Remember the file as it is on disk now, after the session read or wrote it. Never fails. */
export const record = (sessionID: string, target: FileAccess.Target) =>
  Effect.gen(function* () {
    if (!enabled) return
    const seen = yield* stat(target)
    if (!seen) return
    let files = sessions.get(sessionID)
    if (!files) {
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next().value
        if (oldest !== undefined) sessions.delete(oldest)
      }
      files = new Map()
      sessions.set(sessionID, files)
    }
    files.set(key(target), seen)
  })

/** Forget a file, for example after the session deleted it. */
export const forget = (sessionID: string, target: FileAccess.Target) =>
  Effect.sync(() => {
    sessions.get(sessionID)?.delete(key(target))
  })

/**
 * Why the session may not change this existing file yet, or undefined when it may. `path` is the path as the model
 * wrote it, used in the message.
 */
export const check = (sessionID: string, target: FileAccess.Target, path: string, action: "edit" | "overwrite") =>
  Effect.gen(function* () {
    if (!enabled) return undefined
    const now = yield* stat(target)
    if (!now) return undefined
    const seen = sessions.get(sessionID)?.get(key(target))
    if (!seen) return `You have not read ${path} in this session. Call read on it first, then ${action} it.`
    if (seen.mtimeMs !== now.mtimeMs || seen.size !== now.size)
      return `${path} changed on disk since you last read it. Call read on it again, then retry.`
    return undefined
  })
