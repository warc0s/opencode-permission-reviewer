import { randomBytes } from "node:crypto"
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs"
import { dirname } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { HOOK_REGISTRATION_KEY } from "./paths.ts"
import { isPlainObject } from "./hook-payload.ts"
import { KNOWN_RISK_TOOLS, matchesEveryTool, uncoveredRiskTools } from "./tool-coverage.ts"

/**
 * Registration of the reviewer in agy's hooks.json. The file holds one entry
 * per named hook group:
 *
 *   { "<name>": { "PreToolUse": [{ "matcher": "<regex>",
 *       "hooks": [{ "type": "command", "command": "…", "timeout": <s> }] }] } }
 *
 * The reviewer owns exactly one key (`permission-reviewer`). Installing and
 * uninstalling rewrite only that key, keep every other entry as-is, refuse to
 * touch a file that is not a JSON object (or is a symlink), refuse when the
 * rewrite would lose anything that is not the reviewer's own, and write
 * atomically only if the file did not change since it was read.
 */

/** Every tool (agy's "*"). The hook itself hands the read-only tools in
 *  PASSTHROUGH_TOOLS back to agy and reviews everything else, so a tool agy
 *  adds or renames is reviewed instead of silently skipped. */
export const DEFAULT_MATCHER = "*"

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
  | { status: "ok"; data: Record<string, unknown>; mode: number; text: string }
  | { status: "invalid"; reason: string }

type HooksText =
  | { status: "missing" }
  | { status: "ok"; text: string; mode: number }
  | { status: "invalid"; reason: string }

/** Raw hooks.json, without following a symlink. Never throws. */
function readHooksText(path: string): HooksText {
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
    return {
      status: "ok",
      text: buffer.subarray(0, read).toString("utf8"),
      mode: info.mode & 0o777,
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { status: "missing" }
    return { status: "invalid", reason: `cannot be read (${errorCode(error)})` }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Read hooks.json without following a symlink. Never throws. */
export function readHooksFile(path: string): HooksFile {
  const raw = readHooksText(path)
  if (raw.status !== "ok") return raw
  const { text, mode } = raw
  if (!text.trim()) return { status: "ok", data: {}, mode, text }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { status: "invalid", reason: "is not valid JSON" }
  }
  if (!isPlainObject(data)) return { status: "invalid", reason: "is not a JSON object" }
  return { status: "ok", data, mode, text }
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

export type FoundRegistration =
  | { registered: false }
  | {
      registered: true
      /** Present when the entry has the shape `init` writes. */
      registration?: HookRegistration
      /** Some level of the entry sets `enabled: false`. */
      disabled: boolean
    }

/** The reviewer's registration in a parsed hooks file, if it has the shape
 *  `init` writes. */
export function findRegistration(data: Record<string, unknown>): FoundRegistration {
  if (!Object.prototype.hasOwnProperty.call(data, HOOK_REGISTRATION_KEY))
    return { registered: false }
  const entry = data[HOOK_REGISTRATION_KEY]
  const group =
    isPlainObject(entry) && Array.isArray(entry.PreToolUse) ? entry.PreToolUse[0] : undefined
  const hook = isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks[0] : undefined
  const disabled = [entry, group, hook].some(
    (level) => isPlainObject(level) && level.enabled === false,
  )
  if (
    isPlainObject(group) &&
    typeof group.matcher === "string" &&
    isPlainObject(hook) &&
    hook.type === "command" &&
    typeof hook.command === "string"
  ) {
    return {
      registered: true,
      disabled,
      registration: {
        matcher: group.matcher,
        command: hook.command,
        timeout: typeof hook.timeout === "number" ? hook.timeout : 30,
      },
    }
  }
  return { registered: true, disabled }
}

/** Parts of an existing reviewer entry that `init` would not write (and so
 *  would discard on update): other events, more groups or hooks, extra keys,
 *  a hook of another type. Paths only, never values. */
export function foreignContent(entry: unknown): string[] {
  if (!isPlainObject(entry)) return ["(the entry is not an object)"]
  const found: string[] = []
  for (const key of Object.keys(entry)) if (key !== "PreToolUse") found.push(prop("", key))
  const groups = entry.PreToolUse
  if (groups === undefined) return found
  if (!Array.isArray(groups)) return [...found, "PreToolUse"]
  groups.forEach((group, g) => {
    if (g > 0 || !isPlainObject(group)) {
      found.push(`PreToolUse[${g}]`)
      return
    }
    for (const key of Object.keys(group))
      if (key !== "matcher" && key !== "hooks") found.push(prop("PreToolUse[0]", key))
    const hooks = group.hooks
    if (hooks === undefined) return
    if (!Array.isArray(hooks)) {
      found.push("PreToolUse[0].hooks")
      return
    }
    hooks.forEach((hook, h) => {
      if (h > 0 || !isPlainObject(hook) || (hook.type !== undefined && hook.type !== "command")) {
        found.push(`PreToolUse[0].hooks[${h}]`)
        return
      }
      for (const key of Object.keys(hook))
        if (key !== "type" && key !== "command" && key !== "timeout")
          found.push(prop("PreToolUse[0].hooks[0]", key))
    })
  })
  return found
}

export type HooksPlan =
  | {
      action: "add" | "update" | "remove"
      path: string
      content: string
      mode: number
      /** The file as read when planning (null: it did not exist). */
      original: string | null
      /** Content of the reviewer's own entry that the change drops (--force). */
      discarded?: string[]
    }
  | { action: "unchanged" | "absent"; path: string }
  | { action: "refuse"; path: string; reason: string; discarded?: string[] }

export interface PlanOptions {
  /** Replace a reviewer entry with foreign content, or a read-only file. */
  force?: boolean
}

/** Plan registering (or refreshing) the reviewer hook. */
export function planInstall(
  path: string,
  registration: HookRegistration,
  options: PlanOptions = {},
): HooksPlan {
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
      original: null,
    }
  const existing = file.data[HOOK_REGISTRATION_KEY]
  const present = Object.prototype.hasOwnProperty.call(file.data, HOOK_REGISTRATION_KEY)
  if (present && isDeepStrictEqual(existing, entry)) return { action: "unchanged", path }
  const blocked = rewriteProblem(path, file, options)
  if (blocked !== undefined) return { action: "refuse", path, reason: blocked }
  const discarded = present ? foreignContent(existing) : []
  if (discarded.length > 0 && !options.force)
    return {
      action: "refuse",
      path,
      discarded,
      reason: `the "${HOOK_REGISTRATION_KEY}" entry in ${path} holds content init does not write (${discarded.join(", ")}); replacing it would lose that. Move it to another entry, or pass --force to replace the entry anyway`,
    }
  return {
    action: present ? "update" : "add",
    path,
    content: serialize({ ...file.data, [HOOK_REGISTRATION_KEY]: entry }),
    mode: file.mode,
    original: file.text,
    ...(discarded.length > 0 ? { discarded } : {}),
  }
}

/** Plan removing the reviewer hook (and nothing else). */
export function planUninstall(path: string, options: PlanOptions = {}): HooksPlan {
  const file = readHooksFile(path)
  if (file.status === "missing") return { action: "absent", path }
  if (file.status === "invalid")
    return { action: "refuse", path, reason: `${path} ${file.reason}; it was left untouched` }
  if (!Object.prototype.hasOwnProperty.call(file.data, HOOK_REGISTRATION_KEY))
    return { action: "absent", path }
  const blocked = rewriteProblem(path, file, options)
  if (blocked !== undefined) return { action: "refuse", path, reason: blocked }
  const rest = { ...file.data }
  delete rest[HOOK_REGISTRATION_KEY]
  return { action: "remove", path, content: serialize(rest), mode: file.mode, original: file.text }
}

/** Why rewriting an existing file is not safe, if it is not: it is read-only
 *  for this user (unless forced), or re-serializing the entries that are not
 *  the reviewer's would not reproduce them faithfully. */
function rewriteProblem(
  path: string,
  file: Extract<HooksFile, { status: "ok" }>,
  options: PlanOptions,
): string | undefined {
  if (!options.force) {
    try {
      accessSync(path, fsConstants.W_OK)
    } catch {
      return `${path} is not writable by you; it was left untouched (pass --force to replace it anyway, keeping its mode)`
    }
  }
  const fidelity = fidelityProblem(file)
  if (fidelity !== undefined)
    return `${path} cannot be rewritten without changing other hooks: ${fidelity}. Edit the "${HOOK_REGISTRATION_KEY}" entry by hand instead; the file was left untouched`
  return undefined
}

/** Whether JSON.parse + JSON.stringify would change what agy reads from the
 *  entries that are not the reviewer's: duplicate keys (only the last one
 *  survives), numbers JavaScript cannot hold exactly, anything else the
 *  round trip does not reproduce. */
function fidelityProblem(file: Extract<HooksFile, { status: "ok" }>): string | undefined {
  const scanned = scanJson(file.text)
  if (scanned !== undefined) return scanned
  const others = { ...file.data }
  delete others[HOOK_REGISTRATION_KEY]
  if (!isDeepStrictEqual(JSON.parse(serialize(others)), others))
    return "the other entries do not survive a JSON round trip"
  return undefined
}

/** Walk JSON text that already parsed and report the first duplicate key (at
 *  the top level, or anywhere outside the reviewer's entry) or number that
 *  does not survive JSON.parse. */
function scanJson(text: string): string | undefined {
  let i = 0
  let problem: string | undefined
  const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
  const LITERAL = /true|false|null/y
  const space = () => {
    while (
      i < text.length &&
      (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")
    )
      i++
  }
  const string = (): string => {
    const start = i
    i++
    while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1
    i++
    return JSON.parse(text.slice(start, i)) as string
  }
  const value = (entry: string | undefined, checked: boolean): void => {
    space()
    const c = text[i]
    if (c === "{" || c === "[") {
      i++
      const keys = new Set<string>()
      space()
      if (text[i] === (c === "{" ? "}" : "]")) {
        i++
        return
      }
      for (;;) {
        space()
        if (c === "{") {
          const key = string()
          space()
          i++ // ':'
          const top = entry === undefined
          if (keys.has(key) && (top || checked))
            problem ??= top
              ? `duplicate key ${JSON.stringify(key)} at the top level`
              : `duplicate key ${JSON.stringify(key)} in entry ${JSON.stringify(entry)}`
          keys.add(key)
          value(top ? key : entry, top ? key !== HOOK_REGISTRATION_KEY : checked)
        } else value(entry, checked)
        space()
        if (text[i] === ",") {
          i++
          continue
        }
        i++
        return
      }
    }
    if (c === '"') {
      string()
      return
    }
    NUMBER.lastIndex = i
    const number = NUMBER.exec(text)
    if (number) {
      i = NUMBER.lastIndex
      if (checked && !exactNumber(number[0]))
        problem ??= `entry ${JSON.stringify(entry)} has a number JSON.parse cannot hold exactly`
      return
    }
    LITERAL.lastIndex = i
    if (LITERAL.exec(text)) {
      i = LITERAL.lastIndex
      return
    }
    throw new Error("unexpected JSON token")
  }
  try {
    value(undefined, true)
  } catch {
    return "its structure could not be verified"
  }
  return problem
}

function exactNumber(literal: string): boolean {
  const number = Number(literal)
  if (!Number.isFinite(number)) return false
  if (/^-?\d+$/.test(literal)) return BigInt(literal) === BigInt(number)
  return true
}

/** The file changed between planning and writing; nothing was written. */
export class HooksChangedError extends Error {
  constructor(path: string) {
    super(
      `${path} changed while it was being updated (another process wrote it); nothing was written. Run the command again`,
    )
    this.name = "HooksChangedError"
  }
}

/** Write a planned change atomically (temp file + rename in the same folder),
 *  provided the file still holds exactly what the plan was made from. */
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
    if (plan.original === null) {
      // A new file: link fails instead of replacing one created meanwhile.
      try {
        linkSync(temp, plan.path)
      } catch (error) {
        if (errorCode(error) === "EEXIST" || existsSync(plan.path))
          throw new HooksChangedError(plan.path)
        renameSync(temp, plan.path)
      }
    } else {
      const current = readHooksText(plan.path)
      if (current.status !== "ok" || current.text !== plan.original)
        throw new HooksChangedError(plan.path)
      renameSync(temp, plan.path)
    }
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    throw error
  } finally {
    rmSync(temp, { force: true })
  }
}

export function validateMatcher(matcher: string): string | undefined {
  if (matchesEveryTool(matcher)) return undefined
  if (!matcher.trim()) return 'the matcher is blank (use "*" for every tool)'
  if (matcher.length > 1024) return "the matcher is longer than 1024 characters"
  try {
    new RegExp(matcher)
  } catch {
    return `the matcher is not a valid regular expression: ${matcher}`
  }
  const unsupported = re2Findings(matcher).errors
  if (unsupported.length > 0)
    return `the matcher uses ${unsupported.join(", ")}, which agy's regular expressions (Go RE2) do not support: ${matcher}`
  return undefined
}

/** Non-fatal remarks about a valid matcher. */
export function matcherWarnings(matcher: string): string[] {
  const warnings = re2Findings(matcher).warnings
  const uncovered = uncoveredRiskTools(matcher)
  if (uncovered.length === KNOWN_RISK_TOOLS.length)
    warnings.push(`the matcher ${matcher} matches none of the known agy tools`)
  else if (uncovered.length > 0)
    warnings.push(
      `the matcher leaves these tools unreviewed: ${uncovered.map((tool) => tool.name).join(", ")}`,
    )
  return warnings
}

/** Constructions JS accepts but Go's RE2 rejects (errors) or reads
 *  differently on older Go releases (warnings). */
function re2Findings(matcher: string): { errors: string[]; warnings: string[] } {
  const errors = new Set<string>()
  const warnings = new Set<string>()
  let inClass = false
  for (let i = 0; i < matcher.length; i++) {
    const c = matcher[i]
    if (c === "\\") {
      const next = matcher[i + 1] ?? ""
      if (/[1-9]/.test(next)) errors.add("backreferences (\\1…)")
      else if (next === "k" && matcher[i + 2] === "<") errors.add("named backreferences (\\k<…>)")
      i++
      continue
    }
    if (inClass) {
      if (c === "]") inClass = false
      continue
    }
    if (c === "[") {
      inClass = true
      continue
    }
    if (c !== "(" || matcher[i + 1] !== "?") continue
    const rest = matcher.slice(i + 2, i + 4)
    if (rest.startsWith("=") || rest.startsWith("!")) errors.add("lookahead ((?= / (?!)")
    else if (rest === "<=" || rest === "<!") errors.add("lookbehind ((?<= / (?<!)")
    else if (rest.startsWith("<"))
      warnings.add("JS-style named groups (?<name>…): RE2 spells them (?P<name>…)")
  }
  return { errors: [...errors], warnings: [...warnings] }
}

function serialize(data: Record<string, unknown>): string {
  return `${JSON.stringify(data, null, 2)}\n`
}

function prop(base: string, key: string): string {
  if (!/^[A-Za-z_][\w-]*$/.test(key)) return `${base}[${JSON.stringify(key)}]`
  return base ? `${base}.${key}` : key
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : error instanceof Error ? error.message : String(error)
}
