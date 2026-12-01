import { randomBytes } from "node:crypto"
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs"
import { dirname } from "node:path"
import { HOOK_REGISTRATION_KEY } from "./paths.ts"
import { isPlainObject } from "./hook-payload.ts"

/**
 * Registration of the reviewer in agy's hooks.json. The file holds one entry
 * per named hook group:
 *
 *   { "<name>": { "PreToolUse": [{ "matcher": "<regex>",
 *       "hooks": [{ "type": "command", "command": "…", "timeout": <s> }] }] } }
 *
 * The reviewer owns exactly one key (`permission-reviewer`). Installing and
 * uninstalling rewrite only that key, keep every other entry as-is, refuse to
 * touch a file that is not a JSON object (or is a symlink), and write
 * atomically.
 */

/** Tools worth a review by default: shell, file writes and edits, MCP calls,
 *  subagents, and web/browser access. Read-only file tools are left to agy. */
export const DEFAULT_MATCHER =
  "^(run_command|write_file|edit_file|call_mcp_tool|mcp_.+|read_resource|invoke_subagent|search_web|read_url_content|browser_.+)$"

const HOOKS_READ_CAP_BYTES = 1024 * 1024

const O_RDONLY = typeof fsConstants.O_RDONLY === "number" ? fsConstants.O_RDONLY : 0
const O_WRONLY = typeof fsConstants.O_WRONLY === "number" ? fsConstants.O_WRONLY : 0
const O_CREAT = typeof fsConstants.O_CREAT === "number" ? fsConstants.O_CREAT : 0
const O_EXCL = typeof fsConstants.O_EXCL === "number" ? fsConstants.O_EXCL : 0
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0
const O_NONBLOCK = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0

export interface HookRegistration {
  matcher: string
  command: string
  /** Seconds before agy kills the hook (and blocks the call). */
  timeout: number
}

export type HooksFile =
  | { status: "missing" }
  | { status: "ok"; data: Record<string, unknown>; mode: number }
  | { status: "invalid"; reason: string }

/** Read hooks.json without following a symlink. Never throws. */
export function readHooksFile(path: string): HooksFile {
  try {
    const link = lstatSync(path, { throwIfNoEntry: false })
    if (link === undefined) return { status: "missing" }
    if (link.isSymbolicLink())
      return { status: "invalid", reason: "is a symlink; edit its target directly" }
  } catch (error) {
    return { status: "invalid", reason: `cannot be inspected (${errorCode(error)})` }
  }
  let fd: number | undefined
  try {
    fd = openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    const info = fstatSync(fd)
    if (!info.isFile()) return { status: "invalid", reason: "is not a regular file" }
    if (info.size > HOOKS_READ_CAP_BYTES)
      return { status: "invalid", reason: `exceeds ${HOOKS_READ_CAP_BYTES} bytes` }
    const buffer = Buffer.alloc(info.size)
    let read = 0
    while (read < info.size) {
      const count = readSync(fd, buffer, read, info.size - read, read)
      if (count === 0) break
      read += count
    }
    const text = buffer.subarray(0, read).toString("utf8")
    if (!text.trim()) return { status: "ok", data: {}, mode: info.mode & 0o777 }
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      return { status: "invalid", reason: "is not valid JSON" }
    }
    if (!isPlainObject(data)) return { status: "invalid", reason: "is not a JSON object" }
    return { status: "ok", data, mode: info.mode & 0o777 }
  } catch (error) {
    return { status: "invalid", reason: `cannot be read (${errorCode(error)})` }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function registrationEntry(registration: HookRegistration): Record<string, unknown> {
  return {
    PreToolUse: [
      {
        matcher: registration.matcher,
        hooks: [{ type: "command", command: registration.command, timeout: registration.timeout }],
      },
    ],
  }
}

/** The reviewer's registration in a parsed hooks file, if it has the shape
 *  `init` writes. */
export function findRegistration(
  data: Record<string, unknown>,
): { registered: false } | { registered: true; registration?: HookRegistration } {
  if (!Object.prototype.hasOwnProperty.call(data, HOOK_REGISTRATION_KEY))
    return { registered: false }
  const entry = data[HOOK_REGISTRATION_KEY]
  const group =
    isPlainObject(entry) && Array.isArray(entry.PreToolUse) ? entry.PreToolUse[0] : undefined
  const hook = isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks[0] : undefined
  if (
    isPlainObject(group) &&
    typeof group.matcher === "string" &&
    isPlainObject(hook) &&
    hook.type === "command" &&
    typeof hook.command === "string"
  ) {
    return {
      registered: true,
      registration: {
        matcher: group.matcher,
        command: hook.command,
        timeout: typeof hook.timeout === "number" ? hook.timeout : 30,
      },
    }
  }
  return { registered: true }
}

export type HooksPlan =
  | {
      action: "add" | "update" | "remove"
      path: string
      content: string
      mode: number
    }
  | { action: "unchanged" | "absent"; path: string }
  | { action: "refuse"; path: string; reason: string }

/** Plan registering (or refreshing) the reviewer hook. */
export function planInstall(path: string, registration: HookRegistration): HooksPlan {
  const matcherError = validateMatcher(registration.matcher)
  if (matcherError !== undefined) return { action: "refuse", path, reason: matcherError }
  const file = readHooksFile(path)
  if (file.status === "invalid")
    return { action: "refuse", path, reason: `${path} ${file.reason}; it was left untouched` }
  const entry = registrationEntry(registration)
  if (file.status === "missing")
    return {
      action: "add",
      path,
      content: serialize({ [HOOK_REGISTRATION_KEY]: entry }),
      mode: 0o600,
    }
  const existing = file.data[HOOK_REGISTRATION_KEY]
  if (existing !== undefined && JSON.stringify(existing) === JSON.stringify(entry))
    return { action: "unchanged", path }
  return {
    action: existing === undefined ? "add" : "update",
    path,
    content: serialize({ ...file.data, [HOOK_REGISTRATION_KEY]: entry }),
    mode: file.mode,
  }
}

/** Plan removing the reviewer hook (and nothing else). */
export function planUninstall(path: string): HooksPlan {
  const file = readHooksFile(path)
  if (file.status === "missing") return { action: "absent", path }
  if (file.status === "invalid")
    return { action: "refuse", path, reason: `${path} ${file.reason}; it was left untouched` }
  if (!Object.prototype.hasOwnProperty.call(file.data, HOOK_REGISTRATION_KEY))
    return { action: "absent", path }
  const rest = { ...file.data }
  delete rest[HOOK_REGISTRATION_KEY]
  return { action: "remove", path, content: serialize(rest), mode: file.mode }
}

/** Write a planned change atomically (temp file + rename in the same folder). */
export function applyPlan(plan: HooksPlan): void {
  if (plan.action !== "add" && plan.action !== "update" && plan.action !== "remove") return
  const directory = dirname(plan.path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temp = `${plan.path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, plan.mode)
    // The creation mode is filtered by the umask; keep the original exactly.
    fchmodSync(fd, plan.mode)
    const data = Buffer.from(plan.content, "utf8")
    let written = 0
    while (written < data.length) written += writeSync(fd, data, written, data.length - written)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, plan.path)
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    rmSync(temp, { force: true })
    throw error
  }
}

export function validateMatcher(matcher: string): string | undefined {
  if (!matcher.trim()) return "the matcher is empty"
  if (matcher.length > 1024) return "the matcher is longer than 1024 characters"
  try {
    new RegExp(matcher)
  } catch {
    return `the matcher is not a valid regular expression: ${matcher}`
  }
  return undefined
}

function serialize(data: Record<string, unknown>): string {
  return `${JSON.stringify(data, null, 2)}\n`
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : error instanceof Error ? error.message : String(error)
}
