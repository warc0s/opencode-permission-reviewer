import { mkdir } from "node:fs/promises"
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  openSync,
  readSync,
  writeSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, resolve } from "node:path"
import type { ReviewAuditRecord, ReviewerConfig } from "./types.ts"
import { redactSecrets } from "./redact.ts"
import { OPENCODE_V1 } from "./core/harness.ts"

/** OpenCode's default audit log; other harnesses pass their profile's
 *  `defaultAuditPath` to the writer and resolver below. */
export const DEFAULT_AUDIT_PATH = OPENCODE_V1.defaultAuditPath

const O_RDONLY = typeof fsConstants.O_RDONLY === "number" ? fsConstants.O_RDONLY : 0
const O_WRONLY = typeof fsConstants.O_WRONLY === "number" ? fsConstants.O_WRONLY : 0
const O_CREAT = typeof fsConstants.O_CREAT === "number" ? fsConstants.O_CREAT : 0
const O_APPEND = typeof fsConstants.O_APPEND === "number" ? fsConstants.O_APPEND : 0
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0
const O_NONBLOCK = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0

/** Expand a leading `~` against the home directory. A `~` path is only ever
 *  anchored to an ABSOLUTE home: Node's homedir() is "" under `HOME=` and a
 *  relative HOME is returned verbatim, and resolving against either would land
 *  in the working directory, usually the repository under review (the same
 *  rule the loader applies to the trusted config layers). Such a path throws
 *  instead of resolving anywhere relative. Other paths resolve as before.
 *  `home` exists for tests. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path !== "~" && !path.startsWith("~/")) return resolve(path)
  if (!isAbsolute(home)) {
    throw new Error(`${path} was not resolved: the home directory is unset or not an absolute path`)
  }
  return path === "~" ? home : resolve(home, path.slice(2))
}

/** Resolve the audit path the way the writer does. `defaultPath` is the
 *  harness profile's `defaultAuditPath` (OpenCode's when omitted). Throws when
 *  the path depends on `~` and the home directory is not absolute (see
 *  expandHome); the writer turns that into a logged write failure. */
export function resolveAuditPath(
  config: ReviewerConfig,
  defaultPath: string = DEFAULT_AUDIT_PATH,
): string {
  return expandHome(config.auditPath ?? defaultPath)
}

/** The required identity/decision fields every audit record must carry. Used
 *  by the report reader to flag truncated or malformed lines. */
const REQUIRED_AUDIT_FIELDS = [
  "timestamp",
  "requestID",
  "sessionID",
  "permission",
  "outcome",
  "reason",
] as const

export interface AuditMissingFields {
  lineNo: number
  missing: string[]
}

export interface AuditSummary {
  path: string
  exists: boolean
  /** True when only the bounded tail (most recent 64 MiB) was summarized:
   *  line counts and timestamps then describe that window, not the file. */
  truncated: boolean
  totalLines: number
  validRecords: number
  invalidLines: number
  bySchemaVersion: Record<string, number>
  byHostGeneration: Record<string, number>
  byApplication: Record<string, number>
  byOutcome: Record<string, number>
  byRiskLevel: Record<string, number>
  byDecisionSource: Record<string, number>
  byPermission: Record<string, number>
  unknownActorNames: Array<{ name: string; count: number }>
  missingRequiredFields: AuditMissingFields[]
  firstTimestamp?: string
  lastTimestamp?: string
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1
}

/** Cap on how much of an audit file the summary reader will pull into memory:
 *  the file is append-only and grows without bound, and the report only needs
 *  the most recent records. When the cap is hit the reader summarizes the tail
 *  (newest records) and flags the truncation. */
const AUDIT_READ_CAP_BYTES = 64 * 1024 * 1024

/** Read the (bounded) tail of an audit file synchronously without loading the
 *  whole file. The size and the bytes both come from the open descriptor, so
 *  the window matches the data actually read. Never throws: any failure to
 *  open/stat/read returns undefined and the caller reports the file as
 *  unreadable. */
function readTail(path: string): { text: string; truncated: boolean } | undefined {
  let fd: number | undefined
  try {
    // O_NOFOLLOW rejects a symlinked audit path and O_NONBLOCK keeps a FIFO
    // from blocking the CLI before fstat can reject the non-regular file.
    fd = openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    const info = fstatSync(fd)
    if (!info.isFile()) return undefined
    const size = info.size
    const truncated = size > AUDIT_READ_CAP_BYTES
    const length = truncated ? AUDIT_READ_CAP_BYTES : size
    const buffer = Buffer.alloc(length)
    const offset = truncated ? size - length : 0
    // When the window does not start at the beginning of the file, its first
    // byte may land mid-line. Peek at the byte just before the window: a
    // newline there means the window already starts at a line boundary, so
    // the first line is whole and must be kept. Otherwise the first line may
    // be partial and is dropped below. A failed peek keeps the old
    // always-strip behavior; it only ever drops one line from the report.
    let atLineBoundary = false
    if (truncated && offset > 0) {
      try {
        const probe = Buffer.alloc(1)
        const seen = readSync(fd, probe, 0, 1, offset - 1)
        atLineBoundary = seen === 1 && probe[0] === 0x0a
      } catch {
        atLineBoundary = false
      }
    }
    let read = 0
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, offset + read)
      if (count === 0) break
      read += count
    }
    // A shrink after fstat can end the read early; decode only the bytes
    // actually read so no zero-padding leaks into the text.
    let text = (read < length ? buffer.subarray(0, read) : buffer).toString("utf8")
    if (truncated && !atLineBoundary) {
      // Drop a possibly partial first line so every summarized line is whole.
      text = text.replace(/^[^\n]*\n/, "")
    }
    return { text, truncated }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSyncSafe(fd)
  }
}

function closeSyncSafe(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // Best effort; the read already succeeded or failed on its own.
  }
}

/** Read an append-only JSONL audit file and summarize it. Never throws: a
 *  missing/unreadable file returns an empty summary with `exists: false`, and
 *  malformed records (wrong shapes, null actors, bad JSON) are counted as
 *  invalid lines instead of aborting the report. */
export function readAuditSummary(path: string): AuditSummary {
  const summary: AuditSummary = {
    path,
    exists: false,
    truncated: false,
    totalLines: 0,
    validRecords: 0,
    invalidLines: 0,
    bySchemaVersion: {},
    byHostGeneration: {},
    byApplication: {},
    byOutcome: {},
    byRiskLevel: {},
    byDecisionSource: {},
    byPermission: {},
    unknownActorNames: [],
    missingRequiredFields: [],
  }
  const read = readTail(path)
  if (read === undefined) return summary
  summary.exists = true
  summary.truncated = read.truncated
  const lines = read.text.split("\n").filter((line) => line.trim().length > 0)
  // When the cap was hit only the tail was read; line counts then describe
  // the summarized window, not the whole file.
  summary.totalLines = lines.length
  const actorCounts = new Map<string, number>()
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1
    let parsed: unknown
    try {
      parsed = JSON.parse(lines[i]!)
    } catch {
      summary.invalidLines++
      continue
    }
    // A bare primitive or null/array is not an audit record; count it as an
    // invalid line instead of throwing on the property accesses below.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      summary.invalidLines++
      continue
    }
    const record = parsed as Record<string, unknown>
    summary.validRecords++
    bump(summary.bySchemaVersion, String(record.schemaVersion ?? 1))
    bump(
      summary.byHostGeneration,
      record.hostGeneration === "v1" ||
        record.hostGeneration === "v2" ||
        record.hostGeneration === "antigravity"
        ? record.hostGeneration
        : "legacy-unspecified",
    )
    if (
      typeof record.application === "string" &&
      [
        "evaluation-returned",
        "reply-accepted",
        "human-pending",
        "superseded",
        "cancelled",
        "unknown",
      ].includes(record.application)
    )
      bump(summary.byApplication, record.application)
    if (typeof record.outcome === "string") bump(summary.byOutcome, record.outcome)
    bump(summary.byRiskLevel, typeof record.riskLevel === "string" ? record.riskLevel : "(none)")
    if (typeof record.decisionSource === "string")
      bump(summary.byDecisionSource, record.decisionSource)
    if (typeof record.permission === "string") bump(summary.byPermission, record.permission)
    if (typeof record.timestamp === "string") {
      if (summary.firstTimestamp === undefined || record.timestamp < summary.firstTimestamp) {
        summary.firstTimestamp = record.timestamp
      }
      if (summary.lastTimestamp === undefined || record.timestamp > summary.lastTimestamp) {
        summary.lastTimestamp = record.timestamp
      }
    }
    const missing = REQUIRED_AUDIT_FIELDS.filter((f) => record[f] === undefined)
    if (missing.length > 0) summary.missingRequiredFields.push({ lineNo, missing })
    const actor =
      typeof record.actor === "object" && record.actor !== null
        ? (record.actor as { name?: string; profile?: string })
        : undefined
    const isUnknown =
      actor === undefined ||
      actor.profile === undefined ||
      actor.profile === "unknown" ||
      actor.name === undefined ||
      actor.name === ""
    if (isUnknown) {
      const rawName = actor?.name ?? (record.actor === undefined ? "(no actor field)" : "(unnamed)")
      // A hostile or corrupted record can put anything in `name`; coerce to a
      // string before it reaches the localeCompare below.
      const name = typeof rawName === "string" ? rawName : JSON.stringify(rawName)
      actorCounts.set(name, (actorCounts.get(name) ?? 0) + 1)
    }
  }
  summary.unknownActorNames = [...actorCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return summary
}

function boundedReason(reason: string): string {
  const normalized = reason.replace(/[\r\n]+/g, " ").trim()
  return normalized.length <= 2_000 ? normalized : `${normalized.slice(0, 2_000)}…`
}

/** `defaultPath` is the harness profile's `defaultAuditPath`, used when the
 *  trusted config sets no `auditPath` (OpenCode's when omitted). */
export function createAuditWriter(
  config: ReviewerConfig,
  logger?: (message: string, details?: unknown) => void,
  defaultPath: string = DEFAULT_AUDIT_PATH,
): ((record: ReviewAuditRecord) => Promise<void>) | undefined {
  if (!config.audit) return
  let path: string
  try {
    path = resolveAuditPath(config, defaultPath)
  } catch (error) {
    // A `~` path without an absolute home has no safe destination: nothing is
    // written anywhere (never relative to the working directory), and every
    // record reports the loss through the same channel as any append failure.
    // The writer still exists so the failure stays visible, and it never
    // throws, so no decision changes.
    const unresolved = config.auditPath ?? defaultPath
    const message = error instanceof Error ? error.message : String(error)
    return async () => {
      logger?.("failed to append audit record", { path: unresolved, error: message })
    }
  }
  let ready: Promise<void> | undefined
  return async (record) => {
    try {
      ready ??= mkdir(dirname(path), { recursive: true }).then(() => {})
      await ready
    } catch (error) {
      // The audit trail is best-effort: a directory that cannot be created
      // loses the record the same way an append failure does, logged and
      // never thrown. The cached promise is cleared so a later record retries
      // the mkdir instead of sticking to the rejection.
      logger?.("failed to append audit record", {
        path,
        error: error instanceof Error ? error.message : String(error),
      })
      ready = undefined
      return
    }
    // Redact the free-text fields (the reason carries transport error messages
    // and provider responses that never passed through the evidence
    // pipeline's redaction). Structural identifiers are left intact: running
    // the redactor over the whole serialized line would also match key names
    // like "sessionID" and corrupt the record's correlation fields.
    const sanitized: ReviewAuditRecord = {
      ...record,
      reason: redactSecrets(boundedReason(record.reason)),
      ...(record.warnings === undefined
        ? {}
        : { warnings: record.warnings.map((warning) => redactSecrets(warning)) }),
      ...(record.policyTrace === undefined
        ? {}
        : {
            policyTrace: {
              ...record.policyTrace,
              // Rule reasons are admin-authored prose; redact them like any
              // other free text without touching the structural fields.
              matchedRules: record.policyTrace.matchedRules.map((match) => ({
                ...match,
                reason: redactSecrets(match.reason),
              })),
            },
          }),
      ...(record.askDecisions === undefined
        ? {}
        : {
            askDecisions: record.askDecisions.map((decision) => ({
              ...decision,
              question: redactSecrets(decision.question),
              answer: redactSecrets(decision.answer),
            })),
          }),
      ...(record.reviewerEscalatedFrom === undefined
        ? {}
        : {
            reviewerEscalatedFrom: {
              ...record.reviewerEscalatedFrom,
              reason: redactSecrets(boundedReason(record.reviewerEscalatedFrom.reason)),
            },
          }),
    }
    try {
      appendAuditLine(path, `${JSON.stringify(sanitized)}\n`)
    } catch (error) {
      // The audit trail is best-effort: a lost record is logged, never thrown.
      logger?.("failed to append audit record", {
        path,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/** Append one JSONL line through an explicitly opened descriptor: O_NOFOLLOW
 *  rejects a symlinked audit path, O_NONBLOCK refuses to hang on a FIFO
 *  destination (a write-open on a readerless FIFO fails with ENXIO instead of
 *  blocking the host forever), the descriptor is verified to be a regular
 *  file before writing, and mode 0600 is asserted on every append — a
 *  pre-existing group- or world-readable audit file is tightened before it
 *  receives new records, matching the documented 0600 guarantee instead of
 *  silently extending a looser mode. If the mode cannot be enforced (for
 *  example a file owned by another user), the append fails rather than adding
 *  records to a readable file. One open per record matches the previous
 *  append-per-call behavior. Throws on failure; the caller logs and swallows. */
function appendAuditLine(path: string, line: string): void {
  let fd: number | undefined
  try {
    // One atomic open covers creation and append without a path check or retry.
    // The creation mode closes the umask window before the first record.
    fd = openSync(path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o600)
    const info = fstatSync(fd)
    if (!info.isFile()) {
      throw new Error(`not a regular file: ${path}`)
    }
    try {
      // 0o7777 so setuid/setgid residue also counts as wrong.
      if ((info.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600)
    } catch (error) {
      throw new Error(
        `cannot enforce mode 0600 on the audit path (chmod 600 it or fix its ownership): ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      )
    }
    const data = Buffer.from(line, "utf8")
    let written = 0
    while (written < data.length) {
      const count = writeSync(fd, data, written, data.length - written)
      written += count
    }
  } finally {
    if (fd !== undefined) closeSyncSafe(fd)
  }
}
