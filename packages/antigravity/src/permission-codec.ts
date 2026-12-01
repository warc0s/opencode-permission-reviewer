import { isAbsolute, relative, resolve, sep } from "node:path"
import type { NormalizedReviewRequest } from "@permission-reviewer/core/core/contracts.ts"
import type { HookPayload } from "./hook-payload.ts"

/**
 * Translate one agy tool call into the PermissionRequest shape the review
 * engine already understands from OpenCode, so the deterministic layers
 * (emergency brake, bash capability analysis, declarative policy, evidence
 * providers) behave the same on both hosts:
 *
 * - `run_command`          → `bash` with the exact command (`metadata.command`)
 *                            and the effective working directory
 * - `write_file`/`edit_file` → `edit` with the absolute target (`metadata.filepath`)
 * - `read_file`            → `read`
 * - `search_web`           → `websearch`; `read_url_content` → `webfetch`
 * - `call_mcp_tool`        → `mcp_<server>_<tool>` (the eager MCP tool name)
 * - `invoke_subagent`      → `task`
 * - anything else (`mcp_*`, `browser_*`, resources, unknown tools) keeps its
 *   own name as a generic permission and is reviewed like any other: an
 *   unknown tool is never passed through silently.
 *
 * A material argument that is missing or has an unexpected type marks the
 * action evidence incomplete, which blocks automatic approval.
 */

export interface AntigravityToolCall {
  payload: HookPayload
  args: Record<string, unknown>
  argsPresent: boolean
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

export function normalizeAntigravityToolCall(
  call: AntigravityToolCall,
  scope: { reviewID: string; generation: string; hostVersion: string },
): NormalizedAntigravityRequest {
  const { payload, args, argsPresent } = call
  const tool = payload.toolCall.name
  const reasons: string[] = []
  const roots = workspaceRoots(payload)
  const toolInput = structuredClone(args)
  const metadata: Record<string, unknown> = { hostTool: tool }
  if (payload.toolCall.id !== undefined) metadata.hostToolCallID = payload.toolCall.id
  let permission: string
  let patterns: string[] = []
  let evidenceDirectory = payload.cwd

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
  const filePath = (key: string): string | undefined => {
    const value = text(key, true)
    if (value === undefined) return undefined
    if (value.trim() === "" || value.includes("\0")) {
      reasons.push(`${tool}: argument ${key} is not a usable path`)
      return undefined
    }
    return resolve(payload.cwd, value)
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
      delete toolInput.CommandLine
      delete toolInput.Cwd
      const input: Record<string, unknown> = {}
      if (command !== undefined) {
        metadata.command = command
        input.command = command
        patterns = [command]
      }
      if (cwd !== undefined && cwd.trim() !== "" && !cwd.includes("\0")) {
        const effective = resolve(payload.cwd, cwd)
        metadata.workdir = effective
        input.workdir = effective
        if (containingRoot(effective, roots) !== undefined) evidenceDirectory = effective
        else
          reasons.push(
            `${tool}: working directory ${effective} is outside the workspace, so relative paths in the command cannot be classified`,
          )
      } else if (cwd !== undefined) {
        reasons.push(`${tool}: argument Cwd is not a usable path`)
      }
      const summary = args.toolSummary
      if (typeof summary === "string" && summary.trim()) metadata.description = summary
      metadata.toolInput = { ...input, ...toolInput }
      break
    }
    case "write_file":
    case "edit_file": {
      permission = "edit"
      const target = filePath("Path")
      if (tool === "write_file") {
        text("Content", true)
        flag("Overwrite")
        flag("Append")
      } else {
        text("Target", true)
        text("Replacement", true)
      }
      if (target !== undefined) {
        metadata.filepath = target
        patterns = [target]
      }
      metadata.toolInput = toolInput
      break
    }
    case "read_file": {
      permission = "read"
      const target = filePath("Path")
      if (target !== undefined) {
        metadata.filepath = target
        patterns = [target]
      }
      metadata.toolInput = toolInput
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
      metadata.toolInput = toolInput
      break
    }
    case "read_url_content": {
      permission = "webfetch"
      const url = typeof args.Url === "string" ? args.Url : args.url
      if (typeof url === "string" && url.trim()) {
        metadata.url = url
        patterns = [url]
      } else reasons.push(`${tool}: argument Url is missing or not a string`)
      metadata.toolInput = toolInput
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
      metadata.toolInput = toolInput
      break
    }
    case "invoke_subagent": {
      permission = "task"
      if (!argsPresent) reasons.push(`${tool}: the call carries no arguments`)
      metadata.toolInput = toolInput
      break
    }
    default: {
      permission = RESERVED_PERMISSIONS.has(tool) ? `antigravity_${tool}` : tool
      if (!argsPresent) reasons.push(`${tool}: the call carries no arguments`)
      const url = typeof args.Url === "string" ? args.Url : args.url
      if (tool.startsWith("browser_") && typeof url === "string") metadata.url = url
      metadata.toolInput = toolInput
    }
  }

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

/** The conversation's cwd and declared workspace folders. */
function workspaceRoots(payload: HookPayload): string[] {
  return [payload.cwd, ...(payload.workspacePaths ?? [])]
}

/** The most specific root that contains `path` (lexically), if any. */
function containingRoot(path: string, roots: string[]): string | undefined {
  let best: string | undefined
  for (const root of roots) {
    const rel = relative(root, path)
    const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    if (inside && (best === undefined || root.length > best.length)) best = root
  }
  return best
}
