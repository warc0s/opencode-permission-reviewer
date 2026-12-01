/**
 * Which agy tools the reviewer covers. The hook is registered for every tool
 * (fail-closed): a new, renamed or older agy tool that writes or runs
 * something is reviewed like any other unknown tool instead of slipping past
 * a list of names. Only the small fixed set below is handed straight back to
 * agy, by exact name.
 */

/** Read-only tools without side effects. The hook answers them at once with
 *  agy's `allow` (which defers to agy's own policy and approves nothing):
 *  no evidence, no model call, no audit record. Exact names only; anything
 *  else, including every unknown tool, is reviewed. */
export const PASSTHROUGH_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "view_file",
  "list_dir",
  "grep_search",
  "find_by_name",
  "list_resources",
  "command_status",
])

export interface RiskTool {
  /** The tool name, or a family written as `prefix_*`. */
  name: string
  /** A concrete name used to test a matcher against the family. */
  sample: string
  /** A matcher that leaves this tool out does not protect the workspace at all. */
  essential: boolean
}

const tool = (name: string, essential = false): RiskTool => ({ name, sample: name, essential })
const family = (prefix: string, sample: string): RiskTool => ({
  name: `${prefix}*`,
  sample,
  essential: false,
})

/** The known agy tools that run, write, or reach outside the workspace: the
 *  single list `init` and `doctor` check matchers against. */
export const KNOWN_RISK_TOOLS: readonly RiskTool[] = [
  // Shell.
  tool("run_command", true),
  tool("send_command_input"),
  // File writes and edits.
  tool("write_file", true),
  tool("edit_file", true),
  tool("write_to_file"),
  tool("replace_file_content"),
  tool("multi_replace_file_content"),
  // MCP, subagents, web and browser.
  tool("call_mcp_tool"),
  family("mcp_", "mcp_server_tool"),
  tool("read_resource"),
  tool("invoke_subagent"),
  tool("search_web"),
  tool("read_url_content"),
  family("browser_", "browser_navigate"),
]

/** agy's two spellings of "every tool". */
export function matchesEveryTool(matcher: string): boolean {
  return matcher === "*" || matcher === ""
}

/** Whether agy would run the hook for `toolName` (Go's regexp matches
 *  anywhere in the name; JS's engine stands in for it here). */
export function matcherCovers(matcher: string, toolName: string): boolean {
  if (matchesEveryTool(matcher)) return true
  try {
    return new RegExp(matcher).test(toolName)
  } catch {
    return false
  }
}

/** Known risk tools the matcher leaves out. */
export function uncoveredRiskTools(matcher: string): RiskTool[] {
  return KNOWN_RISK_TOOLS.filter((risk) => !matcherCovers(matcher, risk.sample))
}
