import { readlink, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { gitDirectory, mutationOperands, readOnlyToolMutation } from "./capability/bash-analyzer.ts"
import { parseCommand } from "./capability/command-parser.ts"
import { globalConfigPath } from "./config/loader.ts"
import type { RequestingCall } from "./context/requesting-call.ts"
import { codePayload } from "./evidence/code-payload.ts"
import { statedShellWorkdir } from "./evidence/shell-workdir.ts"
import { sourceCommand } from "./evidence/source-command.ts"
import { effectiveCommandDirectories } from "./shell-directory.ts"
import { normalizeShellRedirections, SHELL_KEYWORDS, type ShellToken } from "./shell-lexer.ts"
import type { ParsedCommand, PermissionRequest } from "./types.ts"

export const PROTECTED_CONFIG_REASON =
  "This request can change the global OpenCode configuration, which holds the reviewer's own rules, plugins, and providers. Only the user can approve it."

/** Permissions that cannot change a file. */
const READ_PERMISSIONS = new Set(["read", "glob", "grep", "list", "skill"])

/** Permissions whose relative paths name files. Elsewhere a bare string may be
 *  any argument, so it counts only when it is written as a path. */
export const FILE_PERMISSIONS = new Set([
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "external_directory",
])

/** Executables that print the content of the files they are given. */
const CONTENT_READERS = new Set(
  `cat head tail wc stat grep egrep fgrep rg jq yq diff cmp sort uniq cut tr nl od xxd file column
  md5sum sha1sum sha256sum less more bat test [ [[ cd pwd true false sleep exit return break continue
  set done fi esac }`.split(/\s+/),
)

/** Executables that only print, but print names or given text: what reads their
 *  output may act on it. */
const NAME_READERS = new Set(
  `ls find tree du echo printf readlink realpath basename dirname for export`.split(" "),
)

const GIT_READS = new Set("status diff log show ls-files blame grep rev-parse".split(" "))

/** Options whose value is prose for a person. */
const PROSE_OPTION = /^(?:-m|-b|-t|-n|--message|--body|--title|--notes)$/
const PROSE_ASSIGNMENT = /^--(?:message|body|title|notes)=/

/** Commands that take a directory with everything in it. */
const REMOVERS = new Set(["rm", "rmdir", "mv", "unlink", "shred"])

/** Entries of the directory that may be links to a file or directory kept
 *  elsewhere, such as a dotfiles repository. */
const LINKED_ENTRIES = [
  "permission-reviewer.jsonc",
  "opencode.json",
  "opencode.jsonc",
  "config.json",
  "tui.json",
  "plugin",
  "plugins",
]

/** A request that names more paths than this is not checked one by one: it
 *  counts as a change, so padding cannot hide a path. */
const MAX_PATHS = 2_000
const MAX_PATH_CHARS = 4_096
const MAX_LINKS = 8
const PARENT_STEP = /\/\.\.(?=\/|$)/
const MAX_SUBSTITUTION_DEPTH = 3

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

/** The path with every link of its existing part followed, also before `..`. */
export async function physicalPath(path: string): Promise<string> {
  for (let up = path.search(PARENT_STEP); up >= 0; up = path.search(PARENT_STEP)) {
    const above = dirname(await physicalPath(path.slice(0, up) || "/"))
    path = `${above === "/" ? "" : above}${path.slice(up + 3)}` || "/"
  }
  let existing = path
  let links = 0
  const missing: string[] = []
  for (;;) {
    const real = await realPathOf(existing)
    if (real !== undefined) return join(real, ...missing)
    // Writing through a link whose target does not exist yet creates the target.
    const target = await readlink(existing).catch(() => undefined)
    if (target !== undefined && links < MAX_LINKS) {
      links += 1
      existing = resolve(dirname(existing), target)
      continue
    }
    const parent = dirname(existing)
    if (parent === existing) return path
    missing.unshift(basename(existing))
    existing = parent
  }
}

async function protectedPaths(): Promise<string[]> {
  const stated = new Set([dirname(globalConfigPath()), join(homedir(), ".config", "opencode")])
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg !== undefined && isAbsolute(xdg)) stated.add(join(xdg, "opencode"))
  const paths = new Set<string>()
  for (const directory of stated) {
    paths.add(resolve(directory))
    const physical = await physicalPath(directory)
    paths.add(physical)
    for (const name of LINKED_ENTRIES) {
      const real = await realPathOf(join(directory, name))
      if (real !== undefined && !within(real, physical)) paths.add(real)
    }
  }
  return [...paths]
}

/** Expand the home references a shell or a tool accepts at the start of a path. */
export function expandStart(value: string): string {
  if (/^file:/i.test(value)) {
    try {
      return fileURLToPath(new URL(value))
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
  targets: ReadonlyArray<string>,
  includeParent = false,
): Promise<boolean> {
  if (value === "" || /[\0\n]/.test(value)) return false
  const expanded = expandStart(value)
  const paths = isAbsolute(expanded) ? [expanded] : bases.map((base) => `${base}/${expanded}`)
  for (const stated of paths) {
    const path = resolve(stated)
    const candidates = new Set([path])
    if (path.length <= MAX_PATH_CHARS) candidates.add(await physicalPath(path))
    // The system follows a link before `..`; `resolve` drops both as text.
    if (stated.length <= MAX_PATH_CHARS && stated.includes("/.."))
      candidates.add(await physicalPath(stated))
    for (const candidate of candidates) {
      for (const target of targets) {
        if (within(candidate, target) || patternReaches(candidate, target)) return true
        // Moving or removing the parent takes the configuration with it.
        if (includeParent && fold(candidate) === fold(dirname(target))) return true
      }
    }
  }
  return false
}

/** Every one-line string of a tool input, at any depth and also as a key, plus
 *  the files that a patch names in its headers. */
function inputStrings(value: unknown): string[] {
  const found: string[] = []
  const pending: unknown[] = [value]
  while (pending.length > 0) {
    const next = pending.pop()
    if (typeof next === "string") {
      if (!next.includes("\n")) found.push(next.trim())
      else
        for (const [, path] of next.matchAll(
          /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):(.+)$/gm,
        ))
          found.push(path!.trim())
    } else if (typeof next === "object" && next !== null) {
      pending.push(...Object.values(next))
      if (!Array.isArray(next)) found.push(...Object.keys(next))
    }
  }
  return found
}

/** Whether code in another language than shell names the configuration
 *  directory as the parts it joins at run time, the usual way such code builds
 *  a path: `os.path.join(home, ".config", "opencode")`,
 *  `os.environ["XDG_CONFIG_HOME"] + "/opencode"`. */
function codeJoinsConfigPath(request: PermissionRequest): boolean {
  const code = codePayload(request.metadata.toolInput)
  if (code === undefined || code.kind === "shell") return false
  const text = fold(code.code)
  // Literals spliced with `+` or written side by side make one string.
  return [text, text.replace(/['"`]\s*\+?\s*['"`]/g, "")].some((variant) =>
    /(?:^|\/)(?:\.config|\$?xdg_config_home)\/opencode(?![\w.-])/.test(
      variant.replace(/[\s'"`+,()[\]{}/\\]+/g, "/"),
    ),
  )
}

/** Whether a command's text names the configuration directory. */
function mentions(value: string, targets: ReadonlyArray<string>): boolean {
  const text = fold(value.replace(/\\\n/g, "").replace(/['"\\]/g, ""))
  for (const match of text.matchAll(/([^\s=:,;|&()<>]*)\.config\/+opencode(?![\w.-])/g)) {
    // `/srv/image/.config/opencode` is another home. A lone slash is the rest of
    // a path put together in code.
    const start = match[1]!
    if (!/^\/+[^/]/.test(start)) return true
  }
  if (/\$\{?xdg_config_home[^\s;|&]{0,200}\/opencode(?![\w.-])/.test(text)) return true
  return targets.some((path) => {
    const at = text.indexOf(fold(path))
    return at >= 0 && !/[\w.-]/.test(text[at + path.length] ?? "")
  })
}

const base = (command: ReadonlyArray<ShellToken>) => basename(command[0]?.value ?? "")

/** How a command can use a path it is given. */
function commandUse(command: ReadonlyArray<ShellToken>): "content" | "names" | "change" {
  const name = base(command)
  const args = command.slice(1).map((token) => token.value)
  if (name === "git") {
    const reads =
      !args.some((arg) => /^(?:-c|--config-env|--exec-path|--output|-O)/.test(arg)) &&
      GIT_READS.has(args[args[0] === "-C" ? 2 : 0] ?? "")
    return reads ? "content" : "change"
  }
  // `sed -n 1,20p` prints lines; other scripts can write files.
  if (name === "sed")
    return args[0] === "-n" && /^\d+(?:,(?:\d+|\$))?p$/.test(args[1] ?? "") ? "content" : "change"
  if (readOnlyToolMutation([...command], name) !== undefined) return "change"
  return CONTENT_READERS.has(name) ? "content" : NAME_READERS.has(name) ? "names" : "change"
}

/** The arguments that can name a file the command changes, or code it runs. */
function changingArguments(command: ReadonlyArray<ShellToken>): {
  words: string[]
  /** The same, where naming the parent of the configuration is enough. */
  parents: string[]
} {
  const name = base(command)
  const args = command.slice(1).map((token) => token.value)
  if (name === "git" || name === "gh")
    return {
      words: args.filter(
        (arg, index) => !PROSE_ASSIGNMENT.test(arg) && !PROSE_OPTION.test(args[index - 1] ?? ""),
      ),
      parents: [],
    }
  if (["cp", "install", "ln", "mv", "rsync"].includes(name)) {
    const { sources, destinations } = mutationOperands(name, command)
    // A copy into a directory lands under the name of its source.
    const landing = destinations.flatMap((destination) =>
      sources.map((source) => `${destination}/${basename(source)}`),
    )
    // Copying only reads its sources. A link keeps a way to write to them.
    const read = name === "cp" || name === "install" || name === "rsync"
    return {
      words: [...destinations, ...landing, ...(read ? [] : sources)],
      parents: name === "mv" ? sources : args.includes("--delete") ? destinations : [],
    }
  }
  const removes = REMOVERS.has(name) || readOnlyToolMutation([...command], name)?.deletion === true
  return { words: args, parents: removes ? args : [] }
}

/** Whether a shell command can change the configuration. Each command is judged
 *  by what it does with the paths it names, so reading the configuration or
 *  writing about it is not a change. */
async function shellChanges(
  command: string,
  workdir: string | undefined,
  targets: ReadonlyArray<string>,
  parsed: ParsedCommand | undefined,
  depth = 0,
): Promise<boolean> {
  if (/\bopencode-permission-reviewer(?:@\S+)?\s+init\b/.test(command)) return true
  if (parsed === undefined || parsed.analysisTruncated) return mentions(command, targets)

  const directories = effectiveCommandDirectories(
    parsed.segments,
    parsed.effectiveSegments,
    parsed.effective,
    workdir,
  )
  // A substitution runs commands inside a word, and these builtins change what
  // a later name means. Nothing is taken as plain reading then.
  const opaque =
    /\$\(|`|[<>]\(/.test(command) ||
    parsed.effective.some((words) => /^(?:alias|eval|source|\.|trap|enable)$/.test(base(words))) ||
    parsed.segments.some((segment) => segment.tokens[0]?.value === "function") ||
    /(?:^|[\s;&|])[\w-]+\s*\(\s*\)/.test(command)

  // The shell also runs what a quoted word or a here-document substitutes.
  if (depth < MAX_SUBSTITUTION_DEPTH)
    for (const text of [
      ...parsed.segments.flatMap((segment) => segment.tokens.map((token) => token.value)),
      ...parsed.heredocs.filter((item) => !item.expansionDisabled).map((item) => item.bodyBounded),
    ]) {
      if (!/\$\(|`/.test(text) || text === command) continue
      const inner = text.replace(/`/g, "\n")
      if (await shellChanges(inner, undefined, targets, parseCommand(inner), depth + 1)) return true
    }

  let checks = 0
  const reached = async (value: string, from: ReadonlyArray<string>, parent = false) => {
    checks += Math.max(1, from.length)
    if (checks > MAX_PATHS) return true
    return reaches(value, from, targets, parent)
  }
  const named = async (value: string, from: ReadonlyArray<string>, parent = false) =>
    mentions(value, targets) ||
    (from.length === 0 && value.includes("permission-reviewer.json")) ||
    (await reached(value, from, parent)) ||
    (value.includes("=") && (await reached(value.slice(value.indexOf("=") + 1), from, parent)))

  // Text that another command may act on: a variable, a list of names, a script.
  let passedOn = parsed.heredocs.some(
    (heredoc) =>
      mentions(heredoc.bodyBounded, targets) || (heredoc.truncated && mentions(command, targets)),
  )
  let acts = false
  for (const [index, tokens] of parsed.effective.entries()) {
    const owner = parsed.effectiveSegments[index]!
    const segment = normalizeShellRedirections(parsed.segments[owner]!.tokens).tokens
    const prefix = segment
      .slice(0, Math.max(0, segment.length - tokens.length))
      .map((token) => token.value)
    let from = directories[index] ?? []
    if (base(tokens) === "git") {
      const inside = expandStart(gitDirectory(tokens))
      from = isAbsolute(inside) ? [inside] : from.map((directory) => resolve(directory, inside))
    }
    const plain = prefix.every(
      (word) => SHELL_KEYWORDS.has(word) || /^(?:time|timeout|nice|command|\d+[smh]?)$/.test(word),
    )
    const use = opaque || !plain ? "change" : commandUse(tokens)
    const words = tokens.map((token) => token.value)

    let writes = false
    for (const { operator, target } of parsed.redirections[index] ?? []) {
      if (operator.startsWith("<<")) passedOn ||= mentions(target, targets)
      else if (operator.includes(">") && target !== "/dev/null" && !/^\d$|^-$/.test(target)) {
        writes = true
        if (await named(target, from)) return true
      }
    }
    if (use === "change") {
      for (const directory of from) if (await reached(directory, [])) return true
      const { words: changed, parents } = changingArguments(tokens)
      for (const word of opaque ? words : changed) if (await named(word, from)) return true
      for (const word of parents) if (await named(word, from, true)) return true
      if (tokens.length > 0 && !/^(?:git|gh|tee)$/.test(base(tokens))) acts = true
    } else if (use === "names" && !passedOn) {
      const read =
        writes || base(tokens) === "for" || base(tokens) === "export"
          ? true
          : parsed.segments.slice(owner + 1).some((later) => later.precededBy === "|")
      if (read) for (const word of words.slice(1)) passedOn ||= await named(word, from)
    }
  }
  // Everything before a command: assignments and the options of its wrappers.
  for (const [index, segment] of parsed.segments.entries()) {
    if (passedOn) break
    const last = parsed.effectiveSegments.lastIndexOf(index)
    const { tokens } = normalizeShellRedirections(segment.tokens)
    const rest = last < 0 ? 0 : parsed.effective[last]!.length
    passedOn = mentions(
      tokens
        .slice(0, Math.max(0, tokens.length - rest))
        .map((token) => token.value)
        .join(" "),
      targets,
    )
  }
  return passedOn && acts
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
    call?: RequestingCall | undefined
  },
): Promise<boolean> {
  if (READ_PERMISSIONS.has(request.permission)) return false
  const targets = await protectedPaths()
  if (request.permission === "bash")
    return (
      codeJoinsConfigPath(request) ||
      shellChanges(
        sourceCommand(request),
        statedShellWorkdir(request, context.directory),
        targets,
        context.parsed,
      )
    )
  if (request.permission === "external_directory" && context.call !== undefined) {
    // This permission guards reads and writes alike; the call tells them apart.
    const { tool, input } = context.call
    if (READ_PERMISSIONS.has(tool)) return false
    const command = request.metadata.command ?? input.command
    if ((tool === "bash" || tool === "shell") && typeof command === "string")
      return shellChanges(
        command,
        statedShellWorkdir({ ...request, metadata: { toolInput: input } }, context.directory),
        targets,
        parseCommand(command),
      )
  }
  const files = FILE_PERMISSIONS.has(request.permission)
  // V1 reports an edited file relative to the worktree.
  const bases = [context.directory, context.worktree]
  const paths = new Set(
    inputStrings([request.patterns, request.metadata]).filter(
      (value) => files || /^(?:[/~]|\.{1,2}\/|file:|[a-z]:[\\/])/i.test(value),
    ),
  )
  if (paths.size > MAX_PATHS) return true
  for (const value of paths) {
    if (await reaches(value.replace(/\/\*+$/, ""), bases, targets)) return true
  }
  return false
}
