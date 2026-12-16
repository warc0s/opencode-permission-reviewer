import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { globalConfigPath } from "./config/loader.ts"
import { statedShellWorkdir } from "./evidence/shell-workdir.ts"
import { sourceCommand } from "./evidence/source-command.ts"
import { shellCommandSegmentsWithDirectory } from "./ssh-evidence.ts"
import type { CapabilityAssessment, ParsedCommand, PermissionRequest } from "./types.ts"

export const PROTECTED_CONFIG_REASON =
  "This request can change the global OpenCode configuration, which holds the reviewer's own rules, plugins, and providers. Only the user can approve it."

/** Permissions that cannot change a file. */
const READ_PERMISSIONS = new Set(["read", "glob", "grep", "list", "skill"])

/** Permissions whose relative paths name files. Elsewhere a relative string may
 *  be any argument, so only absolute paths count. */
const FILE_PERMISSIONS = new Set([
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "external_directory",
])

/** Executables that only read or print, in the plain form checked below. */
const PLAIN_READERS = new Set([
  ..."cat head tail wc stat ls find grep egrep fgrep rg jq diff cmp du".split(" "),
  ..."sha256sum readlink realpath basename dirname cd pwd echo printf test true [".split(" "),
])

/** Config files that may be links to a file kept elsewhere, such as a dotfiles
 *  repository. */
const CONFIG_FILES = ["permission-reviewer.jsonc", "opencode.json", "opencode.jsonc", "config.json"]

/** A request that names more paths than this is not checked one by one: it
 *  counts as a change, so padding cannot hide a path. */
const MAX_PATHS = 2_000
const MAX_PATH_CHARS = 4_096

interface ProtectedPaths {
  directories: string[]
  files: string[]
}

/** Case is ignored because the default macOS and Windows filesystems do. */
function fold(path: string): string {
  return path.toLowerCase()
}

function within(path: string, directory: string): boolean {
  const rest = relative(fold(directory), fold(path))
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
}

async function realPathOf(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch {
    return
  }
}

/** The path with every link of its existing part followed. */
async function physicalPath(path: string): Promise<string> {
  let existing = path
  const missing: string[] = []
  for (;;) {
    const real = await realPathOf(existing)
    if (real !== undefined) return join(real, ...missing)
    const parent = dirname(existing)
    if (parent === existing) return path
    missing.unshift(basename(existing))
    existing = parent
  }
}

async function protectedPaths(): Promise<ProtectedPaths> {
  const stated = new Set([dirname(globalConfigPath()), join(homedir(), ".config", "opencode")])
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg !== undefined && isAbsolute(xdg)) stated.add(join(xdg, "opencode"))
  const directories = new Set<string>()
  const files = new Set<string>()
  for (const directory of stated) {
    directories.add(resolve(directory))
    directories.add(await physicalPath(directory))
    for (const name of CONFIG_FILES) {
      const real = await realPathOf(join(directory, name))
      if (real !== undefined) files.add(real)
    }
  }
  return { directories: [...directories], files: [...files] }
}

/** Expand the home references a shell or a tool accepts at the start of a path. */
function expandStart(value: string): string {
  if (value.startsWith("file://")) {
    try {
      return fileURLToPath(value)
    } catch {
      return value
    }
  }
  const config = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  return value
    .replace(/^~(?=\/|$)/, () => homedir())
    .replace(/^\$(?:HOME\b|\{HOME\})/, () => homedir())
    .replace(/^\$(?:XDG_CONFIG_HOME\b|\{XDG_CONFIG_HOME(?::?-[^}]*)?\})/, () => config)
}

/** Whether a path whose names may contain shell patterns can expand to the
 *  directory or to something in it. */
function patternReaches(path: string, directory: string): boolean {
  const names = fold(path).split("/")
  const target = fold(directory).split("/")
  if (names.length < target.length) return false
  return target.every((name, index) => {
    const candidate = names[index]!
    if (candidate === name) return true
    if (!/[*?[{$`]/.test(candidate)) return false
    const literal = /^[^*?[{$`]*/.exec(candidate)![0]
    if (!name.startsWith(literal)) return false
    if (/[{$`]/.test(candidate)) return true
    const source = candidate
      .replace(/\[[^\]]*\]/g, "?")
      .replace(/[.+^()|\\\]}[]/g, "\\$&")
      .replace(/\*+/g, ".*")
      .replace(/\?/g, ".")
    return new RegExp(`^${source}$`).test(name)
  })
}

async function reaches(
  value: string,
  bases: ReadonlyArray<string>,
  targets: ProtectedPaths,
  includeParent = false,
): Promise<boolean> {
  if (value === "" || value.length > MAX_PATH_CHARS || /[\0\n]/.test(value)) return false
  const expanded = expandStart(value)
  const paths = isAbsolute(expanded) ? [expanded] : bases.map((base) => join(base, expanded))
  for (const path of paths.map((path) => resolve(path))) {
    for (const candidate of new Set([path, await physicalPath(path)])) {
      if (targets.files.some((file) => fold(file) === fold(candidate))) return true
      for (const directory of targets.directories) {
        if (within(candidate, directory) || patternReaches(candidate, directory)) return true
        // Moving or removing the parent takes the configuration with it.
        if (includeParent && fold(candidate) === fold(dirname(directory))) return true
      }
    }
  }
  return false
}

/** Every short string of a tool input, at any depth, plus the files that a
 *  patch names in its headers. */
function inputStrings(value: unknown): string[] {
  const found: string[] = []
  const pending: unknown[] = [value]
  while (pending.length > 0) {
    const next = pending.pop()
    if (typeof next === "string") {
      if (!next.includes("\n")) found.push(next.trim())
      else
        for (const [, path] of next.matchAll(
          /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm,
        ))
          found.push(path!.trim())
    } else if (typeof next === "object" && next !== null) pending.push(...Object.values(next))
  }
  return found
}

/** Whether every command is a plain reader that writes nowhere. */
function onlyReads(
  parsed: ParsedCommand | undefined,
  capability: CapabilityAssessment | undefined,
): boolean {
  if (parsed === undefined || capability === undefined || parsed.analysisTruncated) return false
  const { workspaceWrite, externalWrite, deletion } = capability.writeEffects
  const effects = [capability.executesCode, workspaceWrite, externalWrite, deletion]
  return (
    effects.every((effect) => effect.value !== true) &&
    !/\$\(|`|[<>]\(/.test(parsed.sanitizedCommand) &&
    parsed.segments.every(
      ({ tokens }) => tokens.length === 0 || PLAIN_READERS.has(tokens[0]!.value),
    ) &&
    parsed.redirections
      .flat()
      .every(
        ({ operator, target }) =>
          !operator.includes(">") || target === "/dev/null" || /^\d$/.test(target),
      )
  )
}

async function shellReaches(
  request: PermissionRequest,
  directory: string,
  targets: ProtectedPaths,
): Promise<boolean> {
  const command = sourceCommand(request)
  // Interpreter code, here-documents, and nested shells name the path inside a
  // longer string. Quotes and escapes do not change what the shell opens.
  const text = fold(command.replace(/\\\n/g, "").replace(/['"\\]/g, ""))
  if (/\.config\/+opencode(?![\w.-])/.test(text)) return true
  if (/\$\{?xdg_config_home[^\s;|&]*\/opencode(?![\w.-])/.test(text)) return true
  for (const path of [...targets.directories, ...targets.files]) {
    const at = text.indexOf(fold(path))
    if (at >= 0 && !/[\w.-]/.test(text[at + path.length] ?? "")) return true
  }

  const workdir = statedShellWorkdir(request, directory)
  const segments = shellCommandSegmentsWithDirectory(command, workdir ?? directory)
  const bases = new Set<string>()
  let unresolved = workdir === undefined
  for (const segment of segments) {
    if (segment.directory === undefined) unresolved = true
    else bases.add(segment.directory)
  }
  if (unresolved && text.includes("permission-reviewer.json")) return true
  for (const base of bases) if (await reaches(base, [], targets)) return true

  const words = new Set<string>()
  for (const word of command.split(/[\s;|&()<>]+/)) {
    const plain = word.replace(/['"\\]/g, "")
    for (const value of [plain, plain.slice(plain.indexOf("=") + 1)])
      if (/[/~$.*?[{]/.test(value)) words.add(value)
    if (words.size > MAX_PATHS) return true
  }
  for (const word of words) if (await reaches(word, [...bases], targets, true)) return true
  return false
}

/** Whether a request can change the user's global OpenCode configuration, which
 *  also holds this plugin's rules. A shell command that names it is included
 *  unless it plainly only reads. A path assembled at run time can still escape
 *  this check; the reviewer judges that command as any other. */
export async function changesProtectedConfig(
  request: PermissionRequest,
  context: {
    directory: string
    worktree: string
    parsed?: ParsedCommand | undefined
    capability?: CapabilityAssessment | undefined
  },
): Promise<boolean> {
  if (READ_PERMISSIONS.has(request.permission)) return false
  const targets = await protectedPaths()
  if (request.permission === "bash") {
    return (
      !onlyReads(context.parsed, context.capability) &&
      (await shellReaches(request, context.directory, targets))
    )
  }
  const files = FILE_PERMISSIONS.has(request.permission)
  // V1 reports an edited file relative to the worktree.
  const bases = files ? [context.directory, context.worktree] : []
  const paths = new Set(
    inputStrings([request.patterns, request.metadata]).filter(
      (value) => files || /^(?:[/~]|file:|[a-z]:[\\/])/i.test(value),
    ),
  )
  if (paths.size > MAX_PATHS) return true
  for (const value of paths) {
    if (await reaches(value.replace(/\/\*+$/, ""), bases, targets)) return true
  }
  return false
}
