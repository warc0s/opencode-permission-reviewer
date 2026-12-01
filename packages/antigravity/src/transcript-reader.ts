import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"
import type { ContextReader } from "@permission-reviewer/core/core/ports.ts"
import { selectIntentMessages } from "@permission-reviewer/core/context.ts"
import type { MessageWithParts } from "@permission-reviewer/core/types.ts"
import { decodeToolArgs, isPlainObject, type HookPayload } from "./hook-payload.ts"
import { antigravityBrainDir } from "./paths.ts"

/**
 * Conversation context for an agy hook, read from the JSONL transcript agy
 * keeps under `~/.gemini/antigravity-cli/brain/<conversationId>/`.
 *
 * Everything read here is UNTRUSTED evidence. The path comes from the hook
 * payload, so it is only followed when it names a `.jsonl` file inside this
 * conversation's own brain directory (symlinks resolved); anything else is
 * treated as "transcript unavailable" and never opened. The read itself is
 * hardened like the config loader's: O_NOFOLLOW, regular files only, and a
 * byte cap that keeps the NEWEST part of a large transcript.
 *
 * Only `USER_INPUT` steps whose source is `USER_EXPLICIT` become user
 * messages, and from those only the `<USER_REQUEST>` body: agy appends
 * `<ADDITIONAL_METADATA>`/`<USER_SETTINGS_CHANGE>` blocks to the same step and
 * they are not something the user asked for.
 */

export const TRANSCRIPT_READ_CAP_BYTES = 2 * 1024 * 1024

/** Bound on one rendered transcript part before the engine's own budgets. */
const MAX_STEP_TEXT_CHARS = 16_000

const O_RDONLY = typeof fsConstants.O_RDONLY === "number" ? fsConstants.O_RDONLY : 0
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0
const O_NONBLOCK = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0

export type TranscriptLocation = { ok: true; path: string } | { ok: false; reason: string }

/** Validate the payload's transcript path against the conversation's brain
 *  directory. Never throws. */
export function resolveTranscriptPath(
  transcriptPath: string | undefined,
  conversationId: string,
  home: string,
): TranscriptLocation {
  try {
    if (transcriptPath === undefined || transcriptPath === "")
      return { ok: false, reason: "the hook payload names no transcript" }
    if (!isAbsolute(transcriptPath) || transcriptPath.includes("\0"))
      return { ok: false, reason: "transcript path is not absolute" }
    if (resolve(transcriptPath) !== transcriptPath)
      return { ok: false, reason: "transcript path is not normalized" }
    if (!transcriptPath.endsWith(".jsonl"))
      return { ok: false, reason: "transcript path is not a .jsonl file" }
    const brain = antigravityBrainDir(home)
    const conversation = join(brain, conversationId)
    if (!transcriptPath.startsWith(conversation + sep))
      return { ok: false, reason: "transcript path is outside this conversation's agy directory" }
    // Lexical containment is not enough when a directory component is a
    // symlink: compare the resolved parents as well.
    let realConversation: string
    let realParent: string
    let realBrain: string
    try {
      realBrain = realpathSync(brain)
      realConversation = realpathSync(conversation)
      realParent = realpathSync(dirname(transcriptPath))
    } catch {
      return { ok: false, reason: "transcript directory does not exist" }
    }
    if (!realConversation.startsWith(realBrain + sep))
      return { ok: false, reason: "conversation directory resolves outside agy's data directory" }
    if (realParent !== realConversation && !realParent.startsWith(realConversation + sep))
      return { ok: false, reason: "transcript directory resolves outside this conversation" }
    return { ok: true, path: transcriptPath }
  } catch {
    return { ok: false, reason: "transcript path could not be validated" }
  }
}

export type TranscriptRead =
  { ok: true; text: string; truncated: boolean } | { ok: false; reason: string }

/** Read at most `cap` bytes from the END of a regular file without following
 *  a final symlink. When the window starts mid-file, the first (possibly
 *  partial) line is dropped. Never throws. */
export function readTranscriptTail(
  path: string,
  cap: number = TRANSCRIPT_READ_CAP_BYTES,
): TranscriptRead {
  let fd: number | undefined
  try {
    try {
      // codeql[js/insecure-temporary-file] read-only open of an existing file.
      fd = openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    } catch (error) {
      const code = (error as { code?: unknown }).code
      return {
        ok: false,
        reason:
          code === "ENOENT"
            ? "transcript file does not exist"
            : code === "ELOOP"
              ? "transcript path is a symlink"
              : `transcript could not be opened (${String(code ?? "unknown error")})`,
      }
    }
    const info = fstatSync(fd)
    if (!info.isFile()) return { ok: false, reason: "transcript is not a regular file" }
    const size = info.size
    const truncated = size > cap
    const length = truncated ? cap : size
    const offset = size - length
    const buffer = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, offset + read)
      if (count === 0) break
      read += count
    }
    let text = buffer.subarray(0, read).toString("utf8")
    if (truncated) {
      let atBoundary = false
      if (offset > 0) {
        const probe = Buffer.alloc(1)
        atBoundary = readSync(fd, probe, 0, 1, offset - 1) === 1 && probe[0] === 0x0a
      }
      if (!atBoundary) {
        const newline = text.indexOf("\n")
        text = newline === -1 ? "" : text.slice(newline + 1)
      }
    }
    return { ok: true, text, truncated }
  } catch (error) {
    const code = (error as { code?: unknown }).code
    return {
      ok: false,
      reason: `transcript could not be read (${String(code ?? "unknown error")})`,
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Best effort.
      }
    }
  }
}

export interface TranscriptStep {
  stepIndex: number | undefined
  source: string | undefined
  type: string | undefined
  status: string | undefined
  createdAt: number | undefined
  content: string | undefined
  error: string | undefined
  toolCalls: Array<{ name: string; args: unknown }>
}

/** Parse transcript JSONL. Malformed lines are counted and skipped. */
export function parseTranscript(text: string): { steps: TranscriptStep[]; invalidLines: number } {
  const steps: TranscriptStep[] = []
  let invalidLines = 0
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      invalidLines++
      continue
    }
    if (!isPlainObject(raw)) {
      invalidLines++
      continue
    }
    const str = (value: unknown) => (typeof value === "string" ? value : undefined)
    const created = str(raw.created_at)
    const time = created === undefined ? Number.NaN : Date.parse(created)
    const toolCalls = Array.isArray(raw.tool_calls)
      ? raw.tool_calls.flatMap((call) =>
          isPlainObject(call) && typeof call.name === "string"
            ? [{ name: call.name, args: decodeTranscriptArgs(call.args) }]
            : [],
        )
      : []
    steps.push({
      stepIndex:
        typeof raw.step_index === "number" && Number.isInteger(raw.step_index)
          ? raw.step_index
          : undefined,
      source: str(raw.source),
      type: str(raw.type),
      status: str(raw.status),
      createdAt: Number.isFinite(time) ? time : undefined,
      content: str(raw.content),
      error: str(raw.error),
      toolCalls,
    })
  }
  return { steps, invalidLines }
}

/** Transcript arguments arrive in three shapes: a plain object, the whole
 *  object JSON-encoded as a string, or an object whose every value is itself
 *  JSON-encoded (the compact `transcript.jsonl`). Decoding is display-only:
 *  the action under review always comes from the hook payload. */
function decodeTranscriptArgs(value: unknown): unknown {
  const decoded = decodeToolArgs(value)
  if (decoded === undefined) return value
  const entries = Object.entries(decoded)
  if (entries.length === 0 || !entries.every(([, item]) => typeof item === "string")) return decoded
  const values: Record<string, unknown> = {}
  for (const [key, item] of entries) {
    try {
      values[key] = JSON.parse(item as string)
    } catch {
      return decoded
    }
  }
  return values
}

/** The user's own words in a USER_INPUT step: the `<USER_REQUEST>` body, or,
 *  without that wrapper, the content minus agy's tagged metadata blocks. */
export function extractUserRequest(content: string): string | undefined {
  const open = "<USER_REQUEST>"
  const close = "</USER_REQUEST>"
  const start = content.indexOf(open)
  let text: string
  if (start !== -1) {
    // Up to the LAST closing tag: agy appends its metadata blocks after the
    // request, so anything before that tag is the user's own text.
    const end = content.lastIndexOf(close)
    if (end < start + open.length) return undefined
    text = content.slice(start + open.length, end)
  } else {
    text = content.replace(/<([A-Z][A-Z0-9_]*)>[\s\S]*?<\/\1>/g, "")
  }
  text = text.trim()
  return text ? text : undefined
}

function bounded(text: string): string {
  return text.length <= MAX_STEP_TEXT_CHARS ? text : `${text.slice(0, MAX_STEP_TEXT_CHARS)}…`
}

/** Translate transcript steps into the message shape the engine reads. */
export function transcriptToMessages(steps: TranscriptStep[]): MessageWithParts[] {
  const messages: MessageWithParts[] = []
  steps.forEach((step, index) => {
    const id = `step-${step.stepIndex ?? `line${index}`}`
    const time = step.createdAt === undefined ? {} : { time: { created: step.createdAt } }
    if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
      const text = step.content === undefined ? undefined : extractUserRequest(step.content)
      if (text !== undefined)
        messages.push({
          info: { id, role: "user", ...time },
          parts: [{ type: "text", text: bounded(text) }],
        })
      return
    }
    const parts: Array<Record<string, unknown>> = []
    if (step.type === "USER_INPUT") {
      // A user-input step that agy did not attribute to the user: visible
      // context, never authorization.
      parts.push({
        type: "text",
        synthetic: true,
        text: bounded(
          `[unattributed input, source=${step.source ?? "unknown"}] ${step.content ?? ""}`,
        ),
      })
    } else {
      const label = [step.type, step.status].filter(Boolean).join(" ")
      const body = [step.error === undefined ? "" : `error: ${step.error}`, step.content ?? ""]
        .filter(Boolean)
        .join("\n")
      if (body) parts.push({ type: "text", text: bounded(label ? `[${label}] ${body}` : body) })
      step.toolCalls.forEach((call, callIndex) =>
        parts.push({
          type: "tool",
          tool: call.name,
          callID: `${id}-${callIndex}`,
          state: { input: call.args },
        }),
      )
    }
    if (parts.length > 0) messages.push({ info: { id, role: "assistant", ...time }, parts })
  })
  return messages
}

export interface TranscriptContext {
  messages: MessageWithParts[]
  /** Why the transcript was not used, when it was not. */
  unavailable?: string
  truncated: boolean
  invalidLines: number
}

/** Load the transcript once and translate it. Never throws. */
export function loadTranscriptContext(payload: HookPayload, home: string): TranscriptContext {
  const location = resolveTranscriptPath(payload.transcriptPath, payload.conversationId, home)
  const read = location.ok ? readTranscriptTail(location.path) : location
  if (!read.ok) return { messages: [], unavailable: read.reason, truncated: false, invalidLines: 0 }
  const { steps, invalidLines } = parseTranscript(read.text)
  return { messages: transcriptToMessages(steps), truncated: read.truncated, invalidLines }
}

function note(text: string): MessageWithParts {
  return { info: { role: "system" }, parts: [{ type: "text", synthetic: true, text }] }
}

/** The host's `lastUserInput`, used when the transcript holds no user step. */
function lastUserInputMessage(payload: HookPayload): MessageWithParts | undefined {
  const text =
    payload.lastUserInput === undefined ? undefined : extractUserRequest(payload.lastUserInput)
  if (text === undefined) return undefined
  return {
    info: { id: "last-user-input", role: "user" },
    parts: [{ type: "text", text: bounded(text) }],
  }
}

/**
 * ContextReader over one agy conversation. agy exposes no session tree to a
 * hook, so the conversation is reported as a top-level session: lineage and
 * delegation evidence are unavailable, and a subagent's hook (if agy runs it
 * under its own conversation) is judged on that conversation's transcript.
 */
export function createAntigravityContextReader(
  payload: HookPayload,
  home: string,
  load: () => TranscriptContext = () => loadTranscriptContext(payload, home),
): ContextReader & { context(): TranscriptContext } {
  let cached: TranscriptContext | undefined
  const context = () => (cached ??= load())
  const check = (sessionID: string) => {
    if (sessionID !== payload.conversationId) throw new Error("Unknown agy conversation")
  }
  const all = (): MessageWithParts[] => {
    const loaded = context()
    const messages = [...loaded.messages]
    if (!messages.some((message) => message.info.role === "user")) {
      const fallback = lastUserInputMessage(payload)
      if (fallback !== undefined) messages.push(fallback)
    }
    return messages
  }
  return {
    context,
    async session(sessionID) {
      check(sessionID)
      return { id: payload.conversationId }
    },
    async messages(sessionID, _directory, limit) {
      check(sessionID)
      const loaded = context()
      const messages = all()
      const notes: MessageWithParts[] = []
      if (loaded.unavailable !== undefined)
        notes.push(
          note(
            `The agy transcript was not used (${loaded.unavailable}); only the host's last user input is available.`,
          ),
        )
      else if (loaded.truncated || messages.length > limit)
        notes.push(note("Earlier conversation steps were omitted from this context."))
      return [...notes, ...messages.slice(-limit)]
    },
    async intentMessages(sessionID, _directory, limit) {
      check(sessionID)
      return selectIntentMessages(all(), limit)
    },
  }
}
