import { homedir } from "node:os"
import { basename, isAbsolute, resolve } from "node:path"
import {
  normalizeShellRedirections,
  SHELL_KEYWORDS,
  type CommandSegment,
  type ShellSegment,
  type ShellToken,
} from "./shell-lexer.ts"

/*
 * Where each command of a shell script runs.
 *
 * Follows `cd` through operators, groups, and subshells without running
 * anything. Shared by the evidence providers, the capability analyzer, and the
 * emergency brake, so they agree on what a relative path names.
 */

export interface ShellCommandSegmentWithDirectory {
  tokens: string[]
  preceding?: string
  readsInput?: true
  /** The segment is the last one of a `( ... )` group. */
  endsGroup?: true
  /** The one directory the segment runs in. Absent when it is unknown or one
   *  of several. */
  directory?: string
  directoryReason?: string
  /** Every directory the segment may run in: `cd x; cmd` keeps the old one and
   *  the new one. Empty when it cannot be resolved. */
  directories: string[]
}

/** A set of directories. No `list` means unknown; an empty one means that the
 *  point is never reached, as after `exit`. */
interface Where {
  list?: string[]
  reason?: string
}

const MAX_CANDIDATES = 8
const CD_PREFIXES = new Set(["builtin", "command", "time"])
const DIRECTORY_BUILTINS = new Set(["cd", "pushd", "popd"])
const LOOPS = new Set(["while", "until", "for", "select"])

/** Wrappers that run the command in another filesystem, machine, or login
 *  environment, where the tracked directory says nothing. */
const SCOPE_WRAPPERS = new Set(
  "ssh chroot docker podman kubectl nsenter systemd-run su runuser".split(" "),
)

/** Whether wrapper tokens before a command change its starting directory. */
export function prefixChangesDirectory(prefix: ReadonlyArray<string>): boolean {
  const names = prefix.map((token) => basename(token))
  if (names.some((name) => SCOPE_WRAPPERS.has(name))) return true
  // A login shell through sudo or doas starts in the target user's home.
  const login = names.some((name) => name === "sudo" || name === "doas")
  return prefix.some(
    (token) =>
      /^-(?!-)[^-]*[CDR]/.test(token) ||
      /^--(?:chdir|chroot|working-directory|wd|root)(?:=|$)/.test(token) ||
      (login && (token === "--login" || /^-[A-Za-z]*i/.test(token))),
  )
}

function withoutPrefixes(tokens: ReadonlyArray<string>, skip: ReadonlySet<string>): string[] {
  let index = 0
  while (skip.has(tokens[index] ?? "")) index += 1
  return tokens.slice(index)
}

/** The directory builtin a command runs, with its arguments. */
function directoryBuiltin(tokens: ReadonlyArray<string>): string[] | undefined {
  const words = withoutPrefixes(withoutPrefixes(tokens, SHELL_KEYWORDS), CD_PREFIXES)
  return DIRECTORY_BUILTINS.has(words[0] ?? "") ? words : undefined
}

const unknown = (reason: string): Where => ({ reason })

function builtinTarget(words: ReadonlyArray<string>, from: Where): Where {
  if (words[0] === "popd") return unknown("popd target is not tracked")
  let index = 1
  while (/^-[LPe@]+$/.test(words[index] ?? "")) index += 1
  if (words[index] === "--") index += 1
  const values = words.slice(index)
  if (values.length === 0 && words[0] === "cd") return { list: [homedir()] }
  if (values.length !== 1) return unknown("cd target is absent or ambiguous")
  const target = values[0]!.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, () => homedir())
  if (/[$`*?{}<>[]/.test(target)) return unknown("cd target contains unresolved shell expansion")
  if (target === "~" || target.startsWith("~/"))
    return { list: [resolve(homedir(), target.slice(2))] }
  if (/^[-+~]/.test(target)) return unknown("cd target is not a plain path")
  if (isAbsolute(target)) return { list: [resolve(target)] }
  if (from.list === undefined)
    return unknown("relative cd target follows an unresolved working directory")
  return { list: [...new Set(from.list.map((directory) => resolve(directory, target)))] }
}

const AMBIGUOUS = "working directory after cd is conditional or ambiguous"

function either(...states: Where[]): Where {
  const open = states.find((state) => state.list === undefined)
  if (open !== undefined) return open
  const list = [...new Set(states.flatMap((state) => state.list!))]
  return list.length > MAX_CANDIDATES ? unknown(AMBIGUOUS) : { list }
}

const NOWHERE: Where = { list: [] }

/** Where the shell is after a command, when it succeeded and when it failed. */
interface Outcome {
  success: Where
  failure: Where
}

/** One command list: `a && b || c; d`. */
interface List {
  after: Outcome
  /** Where the list, and the pipeline being read, started. */
  start: Where
  at: Where
  /** The operator before that pipeline, and the outcome it applied to. */
  link: { operator: string | undefined; before: Outcome }
  piped: boolean
}

interface Frame {
  kind: "{" | "(" | "$(" | "if" | "loop" | "case" | "function"
  outer: List
  negated: boolean
  /** Where a branch that already ended can leave the shell. */
  ended: Where
  /** Where the branches still to come start. */
  otherwise: Where
  until?: boolean
  name?: string
}

const list = (start: Where): List => {
  const after = { success: start, failure: start }
  return { after, start, at: start, link: { operator: undefined, before: after }, piped: false }
}

/** Follow the working directory through already separated segments. */
export function trackSegmentDirectories(
  segments: ReadonlyArray<CommandSegment>,
  initialDirectory: string | undefined,
): ShellCommandSegmentWithDirectory[] {
  const result: ShellCommandSegmentWithDirectory[] = []
  const initial: Where =
    initialDirectory === undefined
      ? unknown("the starting directory is not known")
      : { list: [resolve(initialDirectory)] }
  let current = list(initial)
  const frames: Frame[] = []
  const changes = segments.some((segment) => directoryBuiltin(segment.tokens) !== undefined)
  const functions = new Set<string>()
  let defining: string | undefined

  /** Move to the next command of the current list. */
  const next = (operator: string | undefined) => {
    const { success, failure } = current.after
    if (operator === "|") {
      // Every part of a pipeline starts where the pipeline did.
      current.piped = true
      return
    }
    const both = either(success, failure)
    current.at =
      operator === "&&"
        ? success
        : operator === "||"
          ? failure
          : operator === "&"
            ? current.start // The list before `&` ran in a subshell.
            : both
    if (operator !== "&&" && operator !== "||") current.start = current.at
    current.link = { operator, before: current.after }
    current.piped = false
  }

  const finish = (outcome: Outcome, negated = false) => {
    const { at, link, piped } = current
    const ran = piped ? { success: at, failure: at } : outcome
    const success = negated ? ran.failure : ran.success
    const failure = negated ? ran.success : ran.failure
    current.after =
      link.operator === "&&"
        ? { success, failure: either(link.before.failure, failure) }
        : link.operator === "||"
          ? { success: either(link.before.success, success), failure }
          : { success, failure }
  }

  const open = (kind: Frame["kind"], start: Where, negated: boolean, extra?: Partial<Frame>) => {
    frames.push({ kind, outer: current, negated, ended: NOWHERE, otherwise: NOWHERE, ...extra })
    current = list(start)
  }

  const close = (frame: Frame, outcome: Outcome) => {
    frames.pop()
    current = frame.outer
    finish(outcome, frame.negated)
  }

  const here = () => either(current.after.success, current.after.failure)

  /** Whether the loop that starts at a segment changes directory, so a later
   *  round starts somewhere else. */
  const loopMoves = (from: number) => {
    let depth = 0
    for (let index = from; index < segments.length; index += 1) {
      const { tokens } = segments[index]!
      const words = withoutPrefixes(tokens, SHELL_KEYWORDS)
      for (const token of tokens.slice(0, tokens.length - words.length + 1))
        if (LOOPS.has(token)) depth += 1
      if (directoryBuiltin(tokens) !== undefined || functions.has(words[0] ?? "")) return true
      if (tokens[0] === "done" && (depth -= 1) <= 0) return false
    }
    return false
  }

  for (const [index, segment] of segments.entries()) {
    const { tokens, endedBy } = segment
    const first = tokens[0]
    const frame = frames.at(-1)
    let word = 0
    let closed = false

    // Words that end or divide an open construct.
    if (first === "}" && (frame?.kind === "{" || frame?.kind === "function")) {
      if (frame.kind === "{") close(frame, current.after)
      else {
        functions.add(frame.name!)
        close(frame, { success: frame.outer.at, failure: frame.outer.at })
      }
      closed = true
    } else if (first === "fi" && frame?.kind === "if") {
      const end = either(frame.ended, here(), frame.otherwise)
      close(frame, { success: end, failure: end })
      closed = true
    } else if (first === "done" && frame?.kind === "loop") {
      const end = either(frame.ended, frame.otherwise)
      close(frame, { success: end, failure: end })
      closed = true
    } else if (first === "esac" && frame?.kind === "case") {
      const end = either(frame.ended, here(), frame.otherwise)
      close(frame, { success: end, failure: end })
      closed = true
    } else if (first === "then" && frame?.kind === "if") {
      frame.otherwise = current.after.failure
      current = list(current.after.success)
      word = 1
    } else if ((first === "else" || first === "elif") && frame?.kind === "if") {
      frame.ended = either(frame.ended, here())
      current = list(frame.otherwise)
      frame.otherwise = NOWHERE
      word = 1
    } else if (first === "do" && frame?.kind === "loop") {
      current = list(frame.until ? current.after.failure : current.after.success)
      word = 1
    } else if (!(tokens.length === 0 && endedBy === ")")) {
      next(segment.preceding)
    }

    // Words that open a construct at the start of a command.
    let negated = false
    for (; !closed && word < tokens.length; word += 1) {
      const token = tokens[word]!
      const { at } = current
      if (token === "!") negated = !negated
      else if (token === "{") {
        if (defining === undefined) open("{", at, negated)
        else {
          // A body runs when it is called, perhaps after a cd elsewhere.
          const start = changes ? unknown("the directory of a function call is not tracked") : at
          open("function", start, false, { name: defining })
          defining = undefined
        }
        negated = false
      } else if (token === "if") {
        open("if", at, negated)
        negated = false
      } else if (LOOPS.has(token)) {
        const start = loopMoves(index)
          ? unknown("a loop changes the working directory between rounds")
          : at
        open("loop", start, negated, { otherwise: start, until: token === "until" })
        negated = false
        if (token === "for" || token === "select") break
      } else if (token === "case") {
        open("case", at, negated, { otherwise: at })
        break
      } else if (token === "function") {
        defining = tokens[word + 1] ?? ""
        word += 1
      } else if (token !== "coproc") break
    }

    result.push({
      tokens,
      ...(segment.preceding === undefined ? {} : { preceding: segment.preceding }),
      ...(segment.readsInput ? { readsInput: true as const } : {}),
      ...(endedBy === ")" ? { endsGroup: true as const } : {}),
      directories: current.at.list ?? [],
      ...(current.at.list?.length === 1
        ? { directory: current.at.list[0]! }
        : { directoryReason: current.at.reason ?? AMBIGUOUS }),
    })

    const words = closed ? [] : tokens.slice(word)
    const isDefinition =
      endedBy === "(" &&
      (words.length === 1 || defining !== undefined) &&
      !/[$<>=]$/.test(words[0] ?? "") &&
      segments[index + 1]?.tokens.length === 0 &&
      segments[index + 1]?.endedBy === ")"
    if (isDefinition) defining ??= words[0]!
    else if (words.length > 0) finish(commandOutcome(words, current.at, functions), negated)

    if (endedBy === "(") open(words.length > 0 ? "$(" : "(", current.at, negated)
    else if (endedBy === ")") {
      const top = frames.at(-1)
      if (top?.kind === "case") {
        // The end of a pattern: its commands start where the case did.
        if (first !== "case") top.ended = either(top.ended, here())
        current = list(top.otherwise)
      } else if (top?.kind === "(") {
        close(top, { success: top.outer.at, failure: top.outer.at })
      } else if (top?.kind === "$(") {
        frames.pop()
        current = top.outer
      }
    }
  }
  return result
}

function commandOutcome(
  words: ReadonlyArray<string>,
  at: Where,
  functions: ReadonlySet<string>,
): Outcome {
  const name = words[0]!
  if (["exit", "return", "break", "continue"].includes(name))
    return { success: NOWHERE, failure: NOWHERE }
  if (name === "true" || name === ":") return { success: at, failure: NOWHERE }
  if (name === "false") return { success: NOWHERE, failure: at }
  if (functions.has(name) || (name === "eval" && /\b(?:cd|pushd|popd)\b/.test(words.join(" ")))) {
    const moved = unknown("a function or eval may change the working directory")
    return { success: moved, failure: moved }
  }
  const change = directoryBuiltin(words)
  if (change === undefined) return { success: at, failure: at }
  const target = builtinTarget(change, at)
  // `cd /` cannot fail.
  const certain = target.list?.length === 1 && target.list[0] === "/"
  return { success: target, failure: certain ? NOWHERE : at }
}

/** The directories each effective command may run in, in order; an empty list
 *  is unknown. `owners[i]` is the index of the segment that command `i` came
 *  from. */
export function effectiveCommandDirectories(
  segments: ReadonlyArray<ShellSegment>,
  owners: ReadonlyArray<number>,
  effective: ReadonlyArray<ReadonlyArray<ShellToken>>,
  initialDirectory: string | undefined,
): string[][] {
  const tracked = trackSegmentDirectories(
    segments.map((segment) => ({
      tokens: normalizeShellRedirections(segment.tokens).tokens.map((token) => token.value),
      ...(segment.precededBy === undefined ? {} : { preceding: segment.precededBy }),
      ...(segment.endedBy === undefined ? {} : { endedBy: segment.endedBy }),
    })),
    initialDirectory,
  )
  let previousOwner = -1
  let inner: Where | undefined
  return effective.map((command, index) => {
    const owner = owners[index]!
    const segment = tracked[owner]!
    if (owner !== previousOwner) inner = undefined
    previousOwner = owner
    const words = command.map((token) => token.value)
    const offset = segment.tokens.length - words.length
    const isTail = offset >= 0 && words.every((word, at) => segment.tokens[offset + at] === word)
    const prefix = isTail ? segment.tokens.slice(0, offset) : segment.tokens
    if (prefixChangesDirectory(prefix)) return []
    const at: Where =
      inner ?? (segment.directories.length === 0 ? {} : { list: segment.directories })
    // A cd inside a command string (`sh -c 'cd x && y'`) lost its operator, so
    // the commands after it may run in either directory.
    if (!isTail && directoryBuiltin(words) !== undefined) {
      const { success, failure } = commandOutcome(words, at, new Set())
      inner = either(success, failure)
    }
    return at.list ?? []
  })
}
