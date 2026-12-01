import { lstatSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { NormalizedReviewRequest } from "@permission-reviewer/core/core/contracts.ts"
import {
  ANTIGRAVITY,
  OPENCODE_V1,
  neutralProjectConfigPath,
  sharedConfigPath,
} from "@permission-reviewer/core/core/harness.ts"
import type { HookPayload } from "./hook-payload.ts"
import { projectHooksPath } from "./paths.ts"

/**
 * Translate one agy tool call into the PermissionRequest shape the review
 * engine already understands from OpenCode, so the deterministic layers
 * (emergency brake, bash capability analysis, declarative policy, evidence
 * providers) behave the same on both hosts:
 *
 * - `run_command`          → `bash` with the exact command (`metadata.command`)
 *                            and the effective working directory
 * - `write_file`/`edit_file` and the older `write_to_file`,
 *   `replace_file_content`, `multi_replace_file_content`
 *                          → `edit` with the absolute target (`metadata.filepath`)
 * - `read_file`            → `read`
 * - `search_web`           → `websearch`; `read_url_content` → `webfetch`
 * - `call_mcp_tool`        → `mcp_<server>_<tool>` (the eager MCP tool name)
 * - `invoke_subagent`      → `task`
 * - anything else (`mcp_*`, `browser_*`, resources, unknown tools) keeps its
 *   own name as a generic permission and is reviewed like any other: an
 *   unknown tool is never passed through silently.
 *
 * The agent controls every argument, so the codec keeps what it derives apart
 * from what the agent sent: the engine-facing fields (`metadata.command`,
 * `metadata.filepath`, `metadata.toolInput` …) are written only by the codec,
 * and the raw arguments are shown to the reviewer under `metadata.hostArgs`,
 * a key the engine never interprets.
 *
 * A material argument that is missing, has an unexpected type, is spelled
 * twice (agy may match argument names case-insensitively), is a path agy might
 * resolve differently than the codec, or targets the reviewer's own control
 * files marks the action evidence incomplete, which blocks automatic approval.
 */

export interface AntigravityToolCall {
  payload: HookPayload
  args: Record<string, unknown>
  argsPresent: boolean
}

export interface NormalizeEnvironment {
  /** Home directory of the user agy runs as (its config and data live there). */
  home: string
}

export interface NormalizedAntigravityRequest extends NormalizedReviewRequest {
  /** Directory relative paths in the action resolve against (evidence and
   *  static analysis run here). */
  evidenceDirectory: string
  /** Workspace root that contains `evidenceDirectory`. */
  worktree: string
  /** Why `actionEvidenceComplete` is false (empty when complete). */
  incompleteReasons: string[]
}

/** Permission names the engine gives a specific meaning. An unknown agy tool
 *  that happens to use one of them must not inherit that meaning. */
const RESERVED_PERMISSIONS = new Set([
  "bash",
  "edit",
  "read",
  "glob",
  "grep",
  "list",
  "websearch",
  "webfetch",
  "task",
  "external_directory",
  "todowrite",
  "skill",
])

const MCP_NAME = /^[A-Za-z0-9_.-]{1,128}$/

/** Argument names each mapped tool reads. A key that differs from one of these
 *  only by case could be what agy actually uses, so it is never ignored. */
const KNOWN_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  run_command: ["CommandLine", "Cwd", "BypassSandbox", "IsDaemon"],
  write_file: ["Path", "Content", "Overwrite", "Append"],
  edit_file: ["Path", "Target", "Replacement"],
  read_file: ["Path"],
  search_web: ["query", "domain"],
  read_url_content: ["Url", "url"],
  call_mcp_tool: ["ServerName", "ToolName", "Arguments"],
  write_to_file: ["TargetFile", "Path", "AbsolutePath", "CodeContent"],
  replace_file_content: ["TargetFile", "Path", "AbsolutePath"],
  multi_replace_file_content: ["TargetFile", "Path", "AbsolutePath"],
}

/** Target path names of the older agy file-writing tools (`write_to_file`,
 *  `replace_file_content`, `multi_replace_file_content`). Their schema is not
 *  confirmed, so every such name is accepted and all present must agree. */
const LEGACY_PATH_ARGUMENTS = ["TargetFile", "Path", "AbsolutePath"] as const

/** Directories whose `hooks.json` agy loads as hook registrations. */
const AGENT_DIRECTORIES = [".agents", ".agent", "_agents", "_agent"]

/** Case folding close to Go's `strings.EqualFold` (which `encoding/json` uses
 *  to match field names): the Kelvin sign and the long s fold too. */
function foldKey(key: string): string {
  return key.toUpperCase().toLowerCase()
}

export function normalizeAntigravityToolCall(
  call: AntigravityToolCall,
  scope: { reviewID: string; generation: string; hostVersion: string },
  environment: NormalizeEnvironment,
): NormalizedAntigravityRequest {
  const { payload, args, argsPresent } = call
  const tool = payload.toolCall.name
  const reasons: string[] = []
  const roots = workspaceRoots(payload)
  const hostArgs = structuredClone(args)
  const metadata: Record<string, unknown> = { hostTool: tool }
  if (payload.toolCall.id !== undefined) metadata.hostToolCallID = payload.toolCall.id
  let permission: string
  let patterns: string[] = []
  let evidenceDirectory = payload.cwd

  const known = KNOWN_ARGUMENTS[tool]
  if (known !== undefined) {
    const canonical = new Map(known.map((name) => [foldKey(name), name]))
    for (const key of Object.keys(args)) {
      const match = canonical.get(foldKey(key))
      if (match !== undefined && !known.includes(key))
        reasons.push(
          `${tool}: argument ${JSON.stringify(key)} differs from ${match} only by case, and agy may read either`,
        )
    }
  }

  const text = (key: string, required: boolean): string | undefined => {
    const value = args[key]
    if (value === undefined) {
      if (required) reasons.push(`${tool}: argument ${key} is missing`)
      return undefined
    }
    if (typeof value !== "string") {
      reasons.push(`${tool}: argument ${key} is not a string`)
      return undefined
    }
    return value
  }
  const flag = (key: string) => {
    const value = args[key]
    if (value !== undefined && typeof value !== "boolean")
      reasons.push(`${tool}: argument ${key} is not a boolean`)
  }
  /** A path argument resolved the way the codec can be sure agy resolves it,
   *  or undefined (with a reason) when that is in doubt. */
  const literalPath = (key: string, value: string): string | undefined => {
    if (value.trim() === "" || value.includes("\0")) {
      reasons.push(`${tool}: argument ${key} is not a usable path`)
      return undefined
    }
    const ambiguity = pathAmbiguity(value)
    if (ambiguity !== undefined) {
      reasons.push(
        `${tool}: argument ${key} ${ambiguity}, so agy may resolve it differently than the reviewer`,
      )
      return undefined
    }
    return resolve(payload.cwd, value)
  }
  const filePath = (key: string): string | undefined => {
    const value = text(key, true)
    return value === undefined ? undefined : literalPath(key, value)
  }
  /** Record where a target really lands (symlinks followed) and refuse
   *  automatic approval for the reviewer's and agy's own control files. */
  const target = (lexical: string, write: boolean) => {
    metadata.filepath = lexical
    patterns = [lexical]
    const physical = physicalPath(lexical)
    if (physical === undefined) {
      reasons.push(
        `${tool}: target ${lexical} goes through a symlink that cannot be resolved, so where it lands is unknown`,
      )
    } else if (physical !== lexical) {
      metadata.realFilepath = physical
    }
    if (!write) return
    if (!isAbsolute(environment.home)) {
      reasons.push(
        `${tool}: the home directory is unknown, so ${lexical} cannot be checked against the reviewer's own control files`,
      )
      return
    }
    const candidates = physical === undefined ? [lexical] : [lexical, physical]
    if (candidates.some((path) => isControlFile(path, environment.home, roots)))
      reasons.push(
        `${tool}: ${lexical} targets the reviewer's own control files (agy hooks, agy data or reviewer configuration)`,
      )
  }

  switch (tool) {
    case "run_command": {
      permission = "bash"
      const command = text("CommandLine", true)
      if (command !== undefined && command.trim() === "")
        reasons.push(`${tool}: argument CommandLine is empty`)
      const cwd = text("Cwd", false)
      flag("BypassSandbox")
      flag("IsDaemon")
      // Shown once, as the derived fields below.
      delete hostArgs.CommandLine
      delete hostArgs.Cwd
      const toolInput: Record<string, unknown> = {}
      if (command !== undefined) {
        metadata.command = command
        toolInput.command = command
        patterns = [command]
      }
      const effective = cwd === undefined ? undefined : literalPath("Cwd", cwd)
      if (effective !== undefined) {
        metadata.workdir = effective
        toolInput.workdir = effective
        const physical = physicalPath(effective)
        if (physical !== undefined && physical !== effective) metadata.realWorkdir = physical
        if (physical === undefined)
          reasons.push(
            `${tool}: working directory ${effective} goes through a symlink that cannot be resolved`,
          )
        else if (
          containingRoot(effective, roots) !== undefined &&
          containingRoot(physical, roots.map(physicalOrSelf)) !== undefined
        )
          evidenceDirectory = effective
        else
          reasons.push(
            `${tool}: working directory ${effective}${physical === effective ? "" : ` (really ${physical})`} is outside the workspace, so relative paths in the command cannot be classified`,
          )
      }
      const summary = args.toolSummary
      if (typeof summary === "string" && summary.trim()) metadata.description = summary
      metadata.toolInput = toolInput
      break
    }
    case "write_file":
    case "edit_file": {
      permission = "edit"
      const path = filePath("Path")
      if (tool === "write_file") {
        text("Content", true)
        flag("Overwrite")
        flag("Append")
      } else {
        text("Target", true)
        text("Replacement", true)
      }
      if (path !== undefined) target(path, true)
      break
    }
    case "write_to_file":
    case "replace_file_content":
    case "multi_replace_file_content": {
      permission = "edit"
      const resolved = new Set<string>()
      let usable = true
      for (const key of LEGACY_PATH_ARGUMENTS) {
        if (args[key] === undefined) continue
        const path = filePath(key)
        if (path === undefined) usable = false
        else resolved.add(path)
      }
      if (resolved.size === 0 && usable)
        reasons.push(`${tool}: no target path argument (${LEGACY_PATH_ARGUMENTS.join(", ")})`)
      else if (resolved.size > 1)
        reasons.push(`${tool}: the target path arguments name different files`)
      for (const path of resolved) target(path, true)
      if (resolved.size > 1) patterns = [...resolved]
      break
    }
    case "read_file": {
      permission = "read"
      const path = filePath("Path")
      if (path !== undefined) target(path, false)
      break
    }
    case "search_web": {
      permission = "websearch"
      const query = text("query", true)
      const domain = text("domain", false)
      if (query !== undefined) {
        metadata.query = query
        patterns = [query]
      }
      if (domain !== undefined) metadata.domain = domain
      break
    }
    case "read_url_content": {
      permission = "webfetch"
      const before = reasons.length
      const url = urlArgument(args, tool, reasons)
      if (url !== undefined && url.trim()) {
        metadata.url = url
        patterns = [url]
      } else if (reasons.length === before)
        reasons.push(`${tool}: argument Url is missing or not a string`)
      break
    }
    case "call_mcp_tool": {
      const server = text("ServerName", true)
      const name = text("ToolName", true)
      if (args.Arguments === undefined) reasons.push(`${tool}: argument Arguments is missing`)
      if (
        server !== undefined &&
        name !== undefined &&
        MCP_NAME.test(server) &&
        MCP_NAME.test(name)
      ) {
        permission = `mcp_${server}_${name}`
      } else {
        permission = tool
        if (server !== undefined && name !== undefined)
          reasons.push(`${tool}: MCP server or tool name contains unexpected characters`)
      }
      if (server !== undefined) metadata.mcpServer = server
      if (name !== undefined) metadata.mcpTool = name
      break
    }
    case "invoke_subagent": {
      permission = "task"
      if (!argsPresent) reasons.push(`${tool}: the call carries no arguments`)
      break
    }
    case "send_command_input": {
      // Input for a process started earlier: as consequential as running a
      // command, but neither that command nor what the input will do is part
      // of the call, so the action can never be seen whole.
      permission = tool
      reasons.push(
        `${tool}: it sends input to an already running process whose command and effect are not part of the call`,
      )
      break
    }
    default: {
      permission = RESERVED_PERMISSIONS.has(tool) ? `antigravity_${tool}` : tool
      if (!argsPresent) reasons.push(`${tool}: the call carries no arguments`)
      if (tool.startsWith("browser_")) {
        const url = urlArgument(args, tool, reasons)
        if (url !== undefined) metadata.url = url
      }
    }
  }

  metadata.hostArgs = hostArgs
  const worktree = containingRoot(evidenceDirectory, roots) ?? payload.cwd
  return {
    ...scope,
    host: "antigravity",
    directory: payload.cwd,
    nativeAction: tool,
    actionEvidenceComplete: reasons.length === 0,
    ...(payload.toolCall.id === undefined ? {} : { hostRequestID: payload.toolCall.id }),
    evidenceDirectory,
    worktree,
    incompleteReasons: reasons,
    request: {
      id: scope.reviewID,
      sessionID: payload.conversationId,
      permission,
      patterns,
      metadata,
      always: [],
    },
  }
}

/** The URL argument. `Url` is the canonical name; `url` is accepted on its
 *  own, but both present with different values is ambiguous. */
function urlArgument(
  args: Record<string, unknown>,
  tool: string,
  reasons: string[],
): string | undefined {
  const upper = args.Url
  const lower = args.url
  if (upper !== undefined && lower !== undefined && upper !== lower) {
    reasons.push(`${tool}: arguments Url and url name different addresses`)
    return undefined
  }
  const url = upper ?? lower
  return typeof url === "string" ? url : undefined
}

/** Why a path string is not a plain literal path, or undefined when it is.
 *  The codec never expands these forms: agy (or a shell) might. */
function pathAmbiguity(value: string): string | undefined {
  if (value !== value.trim()) return "has leading or trailing whitespace"
  if (value.startsWith("~")) return "starts with ~"
  if (value.includes("$")) return "contains $"
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return "has a URL scheme"
  return undefined
}

/** The conversation's cwd and declared workspace folders. */
function workspaceRoots(payload: HookPayload): string[] {
  return [payload.cwd, ...(payload.workspacePaths ?? [])]
}

/** Where `path` really is: symlinks in every existing component followed, the
 *  missing tail appended as is. Undefined when a component is a symlink that
 *  does not resolve (dangling or looping) or cannot be inspected. */
function physicalPath(path: string): string | undefined {
  const missing: string[] = []
  let current = path
  for (;;) {
    try {
      const real = realpathSync(current)
      return missing.length === 0 ? real : join(real, ...missing.reverse())
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined
      try {
        if (lstatSync(current).isSymbolicLink()) return undefined
      } catch {
        // The component does not exist: look at its parent.
      }
    }
    const parent = dirname(current)
    if (parent === current) return path
    missing.push(basename(current))
    current = parent
  }
}

function physicalOrSelf(path: string): string {
  return physicalPath(path) ?? path
}

/** The most specific root that contains `path` (lexically), if any. */
function containingRoot(path: string, roots: string[]): string | undefined {
  let best: string | undefined
  for (const root of roots) {
    if (isWithin(path, root) && (best === undefined || root.length > best.length)) best = root
  }
  return best
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Project-relative control files, matched wherever they appear (any folder can
 *  become a workspace later): agy's hook registrations and every project
 *  config the reviewer loads. */
function projectControlSuffixes(): string[][] {
  const root = sep
  const segments = (path: string) => relative(root, path).split(sep)
  const hooksFile = basename(projectHooksPath(root))
  return [
    ...AGENT_DIRECTORIES.map((directory) => [directory, hooksFile]),
    segments(neutralProjectConfigPath(root)),
    segments(ANTIGRAVITY.projectConfigPath(root)),
    segments(OPENCODE_V1.projectConfigPath(root)),
  ]
}

const PROJECT_CONTROL_SUFFIXES = projectControlSuffixes()

/** True when writing `path` could change how agy runs hooks or how the
 *  reviewer is configured, or touches agy's own data (transcripts included). */
export function isControlFile(path: string, home: string, roots: string[]): boolean {
  const homes = [...new Set([home, physicalOrSelf(home)])]
  for (const base of homes) {
    const userTrees = [join(base, ".gemini"), dirname(sharedConfigPath(base))]
    if (userTrees.some((tree) => isWithin(path, tree))) return true
    if (path === OPENCODE_V1.globalConfigPath(base) || path === ANTIGRAVITY.globalConfigPath(base))
      return true
  }
  const parts = path.split(sep).map(foldKey)
  if (
    PROJECT_CONTROL_SUFFIXES.some(
      (suffix) =>
        parts.length >= suffix.length &&
        suffix.every(
          (segment, index) => parts[parts.length - suffix.length + index] === foldKey(segment),
        ),
    )
  )
    return true
  // Exact project config paths under each root (already covered by the
  // suffixes; kept explicit so a future harness path change is still caught).
  return roots.some((root) =>
    [
      neutralProjectConfigPath(root),
      ANTIGRAVITY.projectConfigPath(root),
      OPENCODE_V1.projectConfigPath(root),
      projectHooksPath(root),
    ].includes(path),
  )
}
