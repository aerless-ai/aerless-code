export * as SessionNotes from "./notes.js"

import { FSUtil } from "@opencode/util/fs-util"
import { Effect } from "effect"
import path from "path"
import type { Database } from "../database/database.js"
import { SessionHistory } from "./history.js"
import type { SessionMessage } from "./message.js"
import { SessionRecentText } from "./recent-text.js"
import type { SessionSchema } from "./schema.js"
import type { SessionStored } from "./stored.js"

/**
 * Per-chat files under `<project>/.aerless/sessions/<chat>/`, kept by the agent's own code rather than the model:
 *
 * - `notes.md`: goal, later requests, user decisions and preferences, files touched, commands run, open tasks. Rebuilt
 *   from the whole stored chat after every turn, before every compaction, and after a rewind, so it always matches the
 *   history (a rewind rolls it back). Only the "Notes from the model" section is the model's, and it is kept as is.
 * - `transcript.md`: the whole chat as plain text, rewritten at the same moments, so a compacted model can read or grep
 *   any detail it lost.
 */

type Stored = SessionMessage.Info | SessionStored.User

export const MODEL_HEADING = "## Notes from the model"

export const paths = (root: string, sessionID: SessionSchema.ID) => {
  const dir = path.join(root, ".aerless", "sessions", sessionID)
  return { dir, notes: path.join(dir, "notes.md"), transcript: path.join(dir, "transcript.md") }
}

export type Refreshed = {
  readonly notes: string
  readonly notesPath: string
  readonly transcriptPath: string
  /** Files read or changed, newest first. */
  readonly files: ReadonlyArray<string>
  /** Skills loaded in this chat, newest first. */
  readonly skills: ReadonlyArray<{ readonly name: string; readonly text: string }>
}

/** Rebuilds the notes and transcript files of `session` from its stored history. */
export const refresh = Effect.fn("SessionNotes.refresh")(function* (
  db: Database.Interface["db"],
  fs: FSUtil.Interface,
  root: string,
  session: SessionSchema.Info,
) {
  const target = paths(root, session.id)
  const stored = yield* SessionHistory.all(db, session.id)
  // A staged rewind keeps its rows until committed; the notes already follow the rewound chat.
  const cut = session.revert ? stored.findIndex((message) => message.id === session.revert?.messageID) : -1
  const messages = cut >= 0 ? stored.slice(0, cut) : stored
  const existing = yield* fs.readFileStringSafe(target.notes).pipe(Effect.orElseSucceed(() => undefined))
  // A fork starts with the parent's model notes.
  const inherited =
    existing === undefined && session.fork
      ? yield* fs
          .readFileStringSafe(paths(root, session.fork.sessionID).notes)
          .pipe(Effect.orElseSucceed(() => undefined))
      : existing
  const facts = collect(messages)
  const notes = render(facts, modelNotes(inherited), session)
  yield* fs.writeWithDirs(target.notes, notes)
  yield* fs.writeWithDirs(target.transcript, transcript(session.id, messages))
  // Chat transcripts are private: the folder ignores itself so a `git add -A` in the project never picks them up.
  const ignore = path.join(path.dirname(target.dir), ".gitignore")
  if (!(yield* fs.existsSafe(ignore))) yield* fs.writeWithDirs(ignore, "*\n")
  return {
    notes,
    notesPath: target.notes,
    transcriptPath: target.transcript,
    files: facts.files.map((file) => file.path),
    skills: facts.skills,
  } satisfies Refreshed
})

/** The model's own section. A file the model wrote before the first rebuild is kept whole as its notes. */
const modelNotes = (text: string | undefined) => {
  if (text === undefined) return ""
  const at = text.indexOf(MODEL_HEADING)
  if (at >= 0) return text.slice(at + MODEL_HEADING.length).trim()
  return text.startsWith("# Chat notes") ? "" : text.trim()
}

const PREFERENCE = /\b(always|never|don't|do not|dont|prefer|instead|from now on|stop|remember|make sure|must|should not|shouldn't)\b/i
const EDITS = new Set(["edit", "write", "patch"])

const collect = (messages: ReadonlyArray<Stored>) => {
  const users = messages.flatMap((message) => (message.type === "user" && message.text.trim() ? [message.text] : []))
  const files = new Map<string, { path: string; verb: string; order: number }>()
  const commands: string[] = []
  const decisions: string[] = []
  const skills = new Map<string, string>()
  const models: string[] = []
  let todos: ReadonlyArray<{ content: string; status: string }> = []
  let order = 0

  const touch = (file: string, verb: string) => {
    const previous = files.get(file)
    // A read never hides that the file was changed.
    const kept = previous && previous.verb !== "read" && verb === "read" ? previous.verb : verb
    files.set(file, { path: file, verb: kept, order: order++ })
  }

  messages.forEach((message) => {
    if (message.type === "user")
      message.skills?.forEach((skill) => skill.text !== undefined && skills.set(skill.name, skill.text))
    if (message.type === "skill") skills.set(message.name, message.text)
    if (message.type === "shell") commands.push(message.command)
    if (message.type === "model-switched") models.push(`${message.model.providerID}/${message.model.id}`)
    if (message.type !== "assistant") return
    message.content.forEach((part) => {
      if (part.type !== "tool" || part.state.status === "streaming") return
      const input = part.state.input
      // Only a call that completed touched its file: a failed or denied one may name a file the model was never let near.
      const done = part.state.status === "completed"
      const file = done && typeof input.path === "string" ? input.path : undefined
      if (part.name === "read" && file) touch(file, "read")
      if (EDITS.has(part.name) && file) touch(file, part.name === "write" ? "written" : "edited")
      if (part.name === "patch" && done)
        Object.values(input).forEach((value) => {
          if (typeof value !== "string") return
          for (const match of value.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm))
            touch(match[2].trim(), match[1] === "Delete" ? "deleted" : match[1] === "Add" ? "written" : "edited")
        })
      if (part.name === "shell" && typeof input.command === "string") commands.push(input.command)
      if (part.name === "todowrite" && Array.isArray(input.todos))
        todos = input.todos.filter(
          (todo): todo is { content: string; status: string } =>
            typeof todo?.content === "string" && typeof todo?.status === "string",
        )
      if (part.name === "question" && part.state.status === "completed")
        decisions.push(
          SessionRecentText.serializeToolContent(part.state.content).replace(/^User has answered your questions: /, ""),
        )
      if (part.name === "skill" && part.state.status === "completed" && typeof input.name === "string")
        skills.set(input.name, SessionRecentText.serializeToolContent(part.state.content))
    })
  })

  const preferences = users.flatMap((text) =>
    text
      .split(/(?<=[.!?])\s+|\n+/)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence.length > 3 && PREFERENCE.test(sentence)),
  )
  return {
    goal: users[0],
    later: users.slice(1),
    preferences: Array.from(new Set(preferences)),
    decisions,
    files: Array.from(files.values()).toSorted((a, b) => b.order - a.order),
    commands,
    todos,
    models,
    skills: Array.from(skills, ([name, text]) => ({ name, text })).toReversed(),
  }
}

const render = (facts: ReturnType<typeof collect>, model: string, session: SessionSchema.Info) => {
  const list = (items: ReadonlyArray<string>) => (items.length ? items.map((item) => `- ${item}`).join("\n") : "(none)")
  const open = facts.todos.filter((todo) => todo.status !== "completed" && todo.status !== "cancelled")
  return [
    "# Chat notes",
    'Kept by AERLESS Code and rewritten after every turn. Add your own notes only under "Notes from the model"; the rest is replaced.',
    ...(session.fork ? ["", `Forked from chat ${session.fork.sessionID}.`] : []),
    "",
    "## Goal (first user message)",
    facts.goal ? clip(facts.goal, 2_000) : "(none)",
    "",
    "## Later requests (newest last)",
    list(facts.later.slice(-12).map((text) => clip(oneLine(text), 400))),
    "",
    "## Decisions the user made",
    list(facts.decisions.slice(-20).map((text) => clip(oneLine(text), 400))),
    "",
    "## User preferences stated in this chat",
    list(facts.preferences.slice(-20).map((text) => clip(oneLine(text), 300))),
    "",
    "## Files touched (newest first)",
    list(facts.files.slice(0, 40).map((file) => `${file.path} (${file.verb})`)),
    "",
    "## Commands run (newest last)",
    list(facts.commands.slice(-25).map((command) => `\`${clip(oneLine(command), 200)}\``)),
    "",
    "## Open tasks",
    open.length ? open.map((todo) => `- [ ] ${todo.content}${todo.status === "in_progress" ? " (in progress)" : ""}`).join("\n") : "(none)",
    ...(facts.models.length ? ["", "## Model changes", list(facts.models)] : []),
    "",
    MODEL_HEADING,
    model,
    "",
  ].join("\n")
}

/** The chat as plain text: everything the user, the assistant and the tools said, with full tool output. */
const transcript = (sessionID: SessionSchema.ID, messages: ReadonlyArray<Stored>) =>
  [
    `# Transcript of chat ${sessionID}`,
    "Written by AERLESS Code: the whole chat, oldest first, with full tool output. Search it for details lost to compaction.",
    ...messages.map(entry).filter(Boolean),
    "",
  ].join("\n\n")

const entry = (message: Stored): string => {
  switch (message.type) {
    case "user": {
      const files = message.files?.map((file) => `[Attached ${file.mime}: ${file.name ?? "file"}]`) ?? []
      return ["## User", message.text, ...files].join("\n")
    }
    case "synthetic":
      return `## Context added by AERLESS Code\n${message.text}`
    case "skill":
      return `## Skill loaded: ${message.name}`
    case "shell":
      return `## User ran a shell command\n$ ${message.command}\n${message.output?.output ?? ""}`
    case "model-switched":
      return `## Model changed to ${message.model.providerID}/${message.model.id}`
    case "compaction":
      return message.status === "completed" && message.summary ? `## Compaction summary\n${message.summary}` : ""
    case "assistant":
      return message.content
        .flatMap((part) => {
          if (part.type === "text") return part.text.trim() ? [`## Assistant\n${part.text}`] : []
          if (part.type === "reasoning") return []
          const input = typeof part.state.input === "string" ? part.state.input : JSON.stringify(part.state.input)
          const output =
            part.state.status === "completed"
              ? SessionRecentText.serializeToolContent(part.state.content)
              : part.state.status === "error"
                ? `Error: ${part.state.error.message}`
                : "(no result)"
          return [`### Tool call: ${part.name}\nInput: ${input}\nOutput:\n${output}`]
        })
        .join("\n\n")
    default:
      return ""
  }
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)} [cut]`)
