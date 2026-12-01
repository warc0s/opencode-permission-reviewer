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
 * payload, so it is only followed when it names a `.jsonl` file directly in
 * this conversation's own log directory (`.system_generated/logs/`, symlinks
 * resolved); anything else is treated as "transcript unavailable" and never
 * opened. The read itself is hardened like the config loader's: O_NOFOLLOW,
 * regular files only, and a byte cap that keeps the NEWEST part of a large
 * transcript.
 *
 * Only `USER_INPUT` steps whose source is `USER_EXPLICIT` become user
 * messages, and from those only the `<USER_REQUEST>` body: agy appends
 * `<ADDITIONAL_METADATA>`/`<USER_SETTINGS_CHANGE>` blocks to the same step and
 * they are not something the user asked for. The host's `lastUserInput` is the
 * authority on the latest user message: a transcript that disagrees with it
 * loses its user steps as intent and is reported as unreliable.
 *
 * Text that the agent or its tools wrote reaches the reviewer quoted: every
 * line after the first starts with a quote marker, so content can never begin
 * a line with the engine's structural tokens (`MESSAGE role=…`, section names,
 * `INTENT actor=…`). User text keeps its lines, except those that look like
 * such a token.
 */

export const TRANSCRIPT_READ_CAP_BYTES = 2 * 1024 * 1024

/** Bound on one rendered transcript part before the engine's own budgets. */
const MAX_STEP_TEXT_CHARS = 16_000

const O_RDONLY = typeof fsConstants.O_RDONLY === "number" ? fsConstants.O_RDONLY : 0
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0
const O_NONBLOCK = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0

/** Where agy writes a conversation's transcripts, below its brain directory. */
const TRANSCRIPT_LOG_SEGMENTS = [".system_generated", "logs"] as const

export function transcriptLogsDir(home: string, conversationId: string): string {
  return join(antigravityBrainDir(home), conversationId, ...TRANSCRIPT_LOG_SEGMENTS)
}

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
    // Only agy's own log directory: the rest of the conversation directory
    // holds artifacts the agent writes itself.
    const logs = transcriptLogsDir(home, conversationId)
    if (dirname(transcriptPath) !== logs)
      return {
        ok: false,
        reason: "transcript path is outside this conversation's agy log directory",
      }
    // Lexical containment is not enough when a directory component is a
    // symlink: compare the resolved directories as well.
    let realConversation: string
    let realParent: string
    let realBrain: string
    let realLogs: string
    try {
      realBrain = realpathSync(brain)
      realConversation = realpathSync(conversation)
      realLogs = realpathSync(logs)
      realParent = realpathSync(dirname(transcriptPath))
    } catch {
      return { ok: false, reason: "transcript directory does not exist" }
    }
    if (!realConversation.startsWith(realBrain + sep))
      return { ok: false, reason: "conversation directory resolves outside agy's data directory" }
    if (realLogs !== join(realConversation, ...TRANSCRIPT_LOG_SEGMENTS) || realParent !== realLogs)
      return { ok: false, reason: "transcript directory resolves outside this conversation's logs" }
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
    // Up to the FIRST closing tag: agy appends metadata blocks (which can
    // carry agent-influenced text, such as open file names) after the
    // request, and a closing tag inside them must not extend the request.
    const end = content.indexOf(close, start + open.length)
    if (end === -1) return undefined
    text = content.slice(start + open.length, end)
  } else {
    text = stripMetadataBlocks(content)
  }
  text = text.trim()
  return text ? text : undefined
}

/** agy's metadata tags are SNAKE_CASE or all caps. Matching ignores case and
 *  attributes; an unclosed block runs to the end of the content. */
const METADATA_TAG = String.raw`(?:[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+|[A-Z][A-Z0-9]+)`
const METADATA_BLOCK = new RegExp(
  String.raw`<(${METADATA_TAG})(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>`,
  "gi",
)
const METADATA_OPEN = new RegExp(String.raw`<${METADATA_TAG}(?:\s[^>]*)?>`, "i")

function stripMetadataBlocks(content: string): string {
  const text = content.replace(METADATA_BLOCK, "")
  const unclosed = text.search(METADATA_OPEN)
  return unclosed === -1 ? text : text.slice(0, unclosed)
}

function bounded(text: string): string {
  return text.length <= MAX_STEP_TEXT_CHARS ? text : `${text.slice(0, MAX_STEP_TEXT_CHARS)}…`
}

/** Every line break a reader (human or model) may treat as one. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/
const QUOTE = "> "

/** A line that could pass for engine structure: a section name or record
 *  header (`DIRECT_USER_INTENT`, `MESSAGE role=user id=…`, `INTENT actor=…`)
 *  or a part prefix (`text: …`), possibly behind invisible characters. */
const STRUCTURAL_LINE =
  /^[\s\u200b-\u200f\u2060\ufeff]*(?:[A-Z][A-Z0-9_]*:?(?:[ \t]+[^\s=]+=.*)?|(?:text|reasoning|tool|file)[ \t]*:.*)[ \t]*$/

/** Agent- or tool-authored text: every line after the first is quoted. Its
 *  first line always follows the engine's own part prefix (`text: `). */
export function quoteUntrustedText(text: string): string {
  return text
    .split(LINE_BREAK)
    .map((line, index) => (index === 0 ? line : `${QUOTE}${line}`))
    .join("\n")
}

/** User-authored text: lines stay as written, except those that could pass
 *  for engine structure (user text opens intent blocks at column 0). */
export function quoteStructuralLines(text: string): string {
  return text
    .split(LINE_BREAK)
    .map((line) => (STRUCTURAL_LINE.test(line) ? `${QUOTE}${line}` : line))
    .join("\n")
}

/** Bodies compare equal when they differ only in whitespace, within the
 *  length bound the reviewer sees. */
function comparableUserText(text: string): string {
  return bounded(text.replace(/\s+/g, " ").trim())
}

function userMessage(id: string, text: string): MessageWithParts {
  // No `time`: a transcript timestamp must not order an old (or a forged
  // future) step after the host's latest user input.
  return {
    info: { id, role: "user" },
    parts: [{ type: "text", text: quoteStructuralLines(bounded(text)) }],
  }
}

function unattributedInput(step: TranscriptStep): Record<string, unknown> {
  // A user-input step that agy did not attribute to the user (or that the
  // host contradicts): visible context, never authorization.
  return {
    type: "text",
    synthetic: true,
    text: quoteUntrustedText(
      bounded(`[unattributed input, source=${step.source ?? "unknown"}] ${step.content ?? ""}`),
    ),
  }
}

/** Translate transcript steps into the message shape the engine reads. With
 *  `demoteUserSteps`, explicit user steps become unattributed context too. */
export function transcriptToMessages(
  steps: TranscriptStep[],
  options: { demoteUserSteps?: boolean } = {},
): MessageWithParts[] {
  const messages: MessageWithParts[] = []
  steps.forEach((step, index) => {
    const id = `step-${step.stepIndex ?? `line${index}`}`
    const time = step.createdAt === undefined ? {} : { time: { created: step.createdAt } }
    if (
      step.type === "USER_INPUT" &&
      step.source === "USER_EXPLICIT" &&
      options.demoteUserSteps !== true
    ) {
      const text = step.content === undefined ? undefined : extractUserRequest(step.content)
      if (text !== undefined) messages.push(userMessage(id, text))
      return
    }
    const parts: Array<Record<string, unknown>> = []
    if (step.type === "USER_INPUT") {
      parts.push(unattributedInput(step))
    } else {
      const label = [step.type, step.status].filter(Boolean).join(" ")
      const body = [step.error === undefined ? "" : `error: ${step.error}`, step.content ?? ""]
        .filter(Boolean)
        .join("\n")
      if (body)
        parts.push({
          type: "text",
          text: quoteUntrustedText(bounded(label ? `[${label}] ${body}` : body)),
        })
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

/** The body of the newest explicit user step, in file order. */
function lastTranscriptUserRequest(steps: TranscriptStep[]): string | undefined {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!
    if (step.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT") continue
    const text = step.content === undefined ? undefined : extractUserRequest(step.content)
    if (text !== undefined) return text
  }
  return undefined
}

export const TRANSCRIPT_DISAGREES_REASON = "transcript and host disagree on the last user input"

export interface TranscriptContext {
  messages: MessageWithParts[]
  /** Why the transcript was not used, when it was not. */
  unavailable?: string
  truncated: boolean
  invalidLines: number
  /** Why the conversation evidence must not support an automatic approval. */
  incompleteReasons?: string[]
}

/** Load the transcript once and translate it. When the host reports the last
 *  user input, the transcript must agree with it: otherwise its user steps are
 *  only context and the host's input is the user's intent. Never throws. */
export function loadTranscriptContext(payload: HookPayload, home: string): TranscriptContext {
  const location = resolveTranscriptPath(payload.transcriptPath, payload.conversationId, home)
  const read = location.ok ? readTranscriptTail(location.path) : location
  if (!read.ok) return { messages: [], unavailable: read.reason, truncated: false, invalidLines: 0 }
  const { steps, invalidLines } = parseTranscript(read.text)
  const host = hostUserRequest(payload)
  const transcript = lastTranscriptUserRequest(steps)
  const disagrees =
    host !== undefined &&
    transcript !== undefined &&
    comparableUserText(host) !== comparableUserText(transcript)
  if (!disagrees)
    return { messages: transcriptToMessages(steps), truncated: read.truncated, invalidLines }
  return {
    messages: [
      ...transcriptToMessages(steps, { demoteUserSteps: true }),
      userMessage(LAST_USER_INPUT_ID, host),
    ],
    truncated: read.truncated,
    invalidLines,
    incompleteReasons: [TRANSCRIPT_DISAGREES_REASON],
  }
}

function note(text: string): MessageWithParts {
  return { info: { role: "system" }, parts: [{ type: "text", synthetic: true, text }] }
}

const LAST_USER_INPUT_ID = "last-user-input"

function hostUserRequest(payload: HookPayload): string | undefined {
  return payload.lastUserInput === undefined ? undefined : extractUserRequest(payload.lastUserInput)
}

/** The host's `lastUserInput`, used when the transcript holds no user step. */
function lastUserInputMessage(payload: HookPayload): MessageWithParts | undefined {
  const text = hostUserRequest(payload)
  return text === undefined ? undefined : userMessage(LAST_USER_INPUT_ID, text)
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
      if (loaded.incompleteReasons?.includes(TRANSCRIPT_DISAGREES_REASON))
        notes.push(
          note(
            "The agy transcript disagrees with the host's last user input: its user steps are shown as unattributed context, and only the host's last user input is the user's request.",
          ),
        )
      return [...notes, ...messages.slice(-limit)]
    },
    async intentMessages(sessionID, _directory, limit) {
      check(sessionID)
      return selectIntentMessages(all(), limit)
    },
  }
}
