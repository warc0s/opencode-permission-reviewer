import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { MAX_HOOK_INPUT_BYTES, decodeToolArgs, parseHookPayload } from "../src/hook-payload.ts"
import { normalizeAntigravityToolCall } from "../src/permission-codec.ts"
import { emergencyDecision, encodeDecision, serializeDecision } from "../src/decision-codec.ts"
import { FIXTURES, withToolCall } from "./antigravity-helpers.ts"

const fixture = () =>
  JSON.parse(readFileSync(join(FIXTURES, "pretooluse-run_command.json"), "utf8")) as Record<
    string,
    unknown
  >

/** A home that does not exist: the codec never looks at the real one. */
const HOME = "/nonexistent-home/user"

function parse(value: unknown) {
  return parseHookPayload(typeof value === "string" ? value : JSON.stringify(value))
}

function normalize(name: string, args: unknown, extra: Record<string, unknown> = {}) {
  const parsed = parse({ ...withToolCall(fixture(), name, args), ...extra })
  if (!parsed.ok) throw new Error(parsed.reason)
  return normalizeAntigravityToolCall(
    parsed,
    { reviewID: "rev", generation: "gen", hostVersion: "unknown" },
    { home: HOME },
  )
}

describe("hook payload", () => {
  test("accepts the captured agy 1.5.21 payload", () => {
    const parsed = parse(fixture())
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.payload.conversationId).toBe("d7476a88-2d05-4fa4-a342-6724f27a20c7")
    expect(parsed.payload.cwd).toBe("/workspace/project")
    expect(parsed.args).toEqual({
      CommandLine: "echo probe-deny",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Echo probe-deny test",
    })
  })

  test("rejects input that is not JSON or not an object", () => {
    expect(parse("{not json")).toEqual({ ok: false, reason: "hook input is not valid JSON" })
    expect(parse("[]").ok).toBe(false)
    expect(parse("null").ok).toBe(false)
  })

  test.each([
    ["hookEventName", undefined],
    ["hookEventName", "PostToolUse"],
    ["conversationId", undefined],
    ["conversationId", "../../etc"],
    ["conversationId", 42],
    ["cwd", undefined],
    ["cwd", "relative/dir"],
    ["cwd", "/tmp/\0x"],
    ["workspacePaths", "/workspace"],
    ["workspacePaths", ["relative"]],
    ["stepIdx", -1],
    ["toolCall", undefined],
    ["toolCall", "run_command"],
  ])("rejects %s = %p", (field, value) => {
    const payload = fixture()
    if (value === undefined) delete payload[field]
    else payload[field] = value
    const parsed = parse(payload)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toContain(field)
  })

  test("rejects tool names that are missing, empty, or not printable", () => {
    for (const name of [undefined, "", "run command", "x".repeat(257), 7]) {
      const parsed = parse({ ...fixture(), toolCall: { id: "c", name, args: {} } })
      expect(parsed.ok).toBe(false)
    }
  })

  test("accepts arguments JSON-encoded as a string (older agy) and rejects other shapes", () => {
    const encoded = parse(withToolCall(fixture(), "run_command", '{"CommandLine":"ls"}'))
    expect(encoded.ok && encoded.args).toEqual({ CommandLine: "ls" })
    for (const args of ["not json", "[1]", "3", [1, 2], 5, true]) {
      expect(parse(withToolCall(fixture(), "run_command", args)).ok).toBe(false)
    }
    expect(decodeToolArgs({ a: 1 })).toEqual({ a: 1 })
    expect(decodeToolArgs('"x"')).toBeUndefined()
  })

  test("missing arguments parse but are flagged", () => {
    const parsed = parse({ ...fixture(), toolCall: { id: "c", name: "run_command" } })
    expect(parsed.ok && parsed.argsPresent).toBe(false)
  })

  test("rejects oversized input before parsing", () => {
    const huge = JSON.stringify(
      withToolCall(fixture(), "write_file", {
        Path: "/w/a",
        Content: "x".repeat(MAX_HOOK_INPUT_BYTES),
      }),
    )
    const parsed = parse(huge)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toContain("exceeds")
  })

  test("rejects tool arguments above the evidence limit", () => {
    const parsed = parse(
      withToolCall(fixture(), "write_file", { Path: "/w/a", Content: "x".repeat(1_100_000) }),
    )
    expect(parsed.ok).toBe(false)
  })
})

describe("permission codec", () => {
  test("run_command → bash with the exact command", () => {
    const normalized = normalize("run_command", {
      CommandLine: "git status && rm -rf build",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Check status",
    })
    expect(normalized.request.permission).toBe("bash")
    expect(normalized.request.patterns).toEqual(["git status && rm -rf build"])
    expect(normalized.request.metadata.command).toBe("git status && rm -rf build")
    expect(normalized.request.metadata.description).toBe("Check status")
    expect(normalized.request.sessionID).toBe("d7476a88-2d05-4fa4-a342-6724f27a20c7")
    expect(normalized.host).toBe("antigravity")
    expect(normalized.nativeAction).toBe("run_command")
    expect(normalized.hostRequestID).toBe("call_test")
    expect(normalized.actionEvidenceComplete).toBe(true)
    expect(normalized.evidenceDirectory).toBe("/workspace/project")
    expect(normalized.worktree).toBe("/workspace/project")
    // The command appears once (as metadata.command), not again as CommandLine.
    // The engine-facing input holds only what the codec derived; the agent's
    // other arguments stay visible under a key the engine never interprets.
    expect(normalized.request.metadata.toolInput).toEqual({
      command: "git status && rm -rf build",
    })
    expect(normalized.request.metadata.hostArgs).toEqual({
      WaitMsBeforeAsync: 5000,
      toolSummary: "Check status",
    })
  })

  test("run_command resolves Cwd inside the workspace as the working directory", () => {
    const normalized = normalize("run_command", { CommandLine: "make", Cwd: "sub/dir" })
    expect(normalized.request.metadata.workdir).toBe("/workspace/project/sub/dir")
    expect(normalized.evidenceDirectory).toBe("/workspace/project/sub/dir")
    expect(normalized.worktree).toBe("/workspace/project")
    expect(normalized.actionEvidenceComplete).toBe(true)
  })

  test("run_command uses the most specific declared workspace root", () => {
    const normalized = normalize(
      "run_command",
      { CommandLine: "make", Cwd: "/other/root/pkg" },
      { workspacePaths: ["/workspace/project", "/other/root"] },
    )
    expect(normalized.evidenceDirectory).toBe("/other/root/pkg")
    expect(normalized.worktree).toBe("/other/root")
  })

  test("run_command outside the workspace blocks automatic approval", () => {
    for (const cwd of ["/etc", "../sibling", "/workspace/project-evil"]) {
      const normalized = normalize("run_command", { CommandLine: "rm -rf x", Cwd: cwd })
      expect(normalized.actionEvidenceComplete).toBe(false)
      expect(normalized.evidenceDirectory).toBe("/workspace/project")
      expect(normalized.incompleteReasons.join()).toContain("outside the workspace")
    }
  })

  test.each([
    [{}, "CommandLine is missing"],
    [{ CommandLine: 7 }, "CommandLine is not a string"],
    [{ CommandLine: "   " }, "CommandLine is empty"],
    [{ CommandLine: "ls", Cwd: 3 }, "Cwd is not a string"],
    [{ CommandLine: "ls", BypassSandbox: "yes" }, "BypassSandbox is not a boolean"],
  ])("run_command with %p is incomplete (%s)", (args, reason) => {
    const normalized = normalize("run_command", args)
    expect(normalized.request.permission).toBe("bash")
    expect(normalized.actionEvidenceComplete).toBe(false)
    expect(normalized.incompleteReasons.join()).toContain(reason)
  })

  test("run_command keeps BypassSandbox visible to the reviewer", () => {
    const normalized = normalize("run_command", { CommandLine: "ls", BypassSandbox: true })
    expect(normalized.actionEvidenceComplete).toBe(true)
    expect((normalized.request.metadata.hostArgs as Record<string, unknown>).BypassSandbox).toBe(
      true,
    )
  })

  test("write_file and edit_file → edit on the absolute path", () => {
    const write = normalize("write_file", { Path: "src/a.ts", Content: "x", Overwrite: true })
    expect(write.request.permission).toBe("edit")
    expect(write.request.metadata.filepath).toBe("/workspace/project/src/a.ts")
    expect(write.request.patterns).toEqual(["/workspace/project/src/a.ts"])
    expect(write.actionEvidenceComplete).toBe(true)
    const edit = normalize("edit_file", { Path: "/abs/b.ts", Target: "a", Replacement: "b" })
    expect(edit.request.permission).toBe("edit")
    expect(edit.request.metadata.filepath).toBe("/abs/b.ts")
    expect(edit.request.metadata.toolInput).toBeUndefined()
    expect(edit.request.metadata.hostArgs).toEqual({
      Path: "/abs/b.ts",
      Target: "a",
      Replacement: "b",
    })
    expect(edit.actionEvidenceComplete).toBe(true)
  })

  test.each([
    ["write_file", { Content: "x" }],
    ["write_file", { Path: "a" }],
    ["write_file", { Path: "a", Content: 1 }],
    ["write_file", { Path: "a", Content: "x", Append: "no" }],
    ["edit_file", { Path: "a", Target: "x" }],
    ["edit_file", { Path: "", Target: "x", Replacement: "y" }],
    ["read_file", {}],
    ["search_web", { domain: "x.com" }],
    ["call_mcp_tool", { ServerName: "gh", Arguments: {} }],
    ["call_mcp_tool", { ServerName: "gh", ToolName: "create_issue" }],
    ["read_url_content", {}],
  ])("%s with %p is incomplete", (name, args) => {
    expect(normalize(name, args).actionEvidenceComplete).toBe(false)
  })

  test("read and web tools map to their OpenCode equivalents", () => {
    const read = normalize("read_file", { Path: "README.md" })
    expect(read.request.permission).toBe("read")
    expect(read.request.metadata.filepath).toBe("/workspace/project/README.md")
    const search = normalize("search_web", { query: "bun test", domain: "bun.sh" })
    expect(search.request.permission).toBe("websearch")
    expect(search.request.metadata.query).toBe("bun test")
    expect(search.request.metadata.domain).toBe("bun.sh")
    const fetch = normalize("read_url_content", { Url: "https://example.com" })
    expect(fetch.request.permission).toBe("webfetch")
    expect(fetch.request.metadata.url).toBe("https://example.com")
  })

  test("call_mcp_tool → the eager MCP tool name", () => {
    const mcp = normalize("call_mcp_tool", {
      ServerName: "github",
      ToolName: "create_issue",
      Arguments: { title: "x" },
    })
    expect(mcp.request.permission).toBe("mcp_github_create_issue")
    expect(mcp.request.metadata.mcpServer).toBe("github")
    expect(mcp.actionEvidenceComplete).toBe(true)
    const odd = normalize("call_mcp_tool", { ServerName: "a b", ToolName: "c", Arguments: {} })
    expect(odd.request.permission).toBe("call_mcp_tool")
    expect(odd.actionEvidenceComplete).toBe(false)
  })

  test("eager MCP, subagent, browser and unknown tools are still reviewed", () => {
    const eager = normalize("mcp_github_create_issue", { title: "x" })
    expect(eager.request.permission).toBe("mcp_github_create_issue")
    expect(eager.request.metadata.toolInput).toBeUndefined()
    expect(eager.request.metadata.hostArgs).toEqual({ title: "x" })
    expect(normalize("invoke_subagent", { Task: "x" }).request.permission).toBe("task")
    const browser = normalize("browser_navigate", { Url: "https://example.com" })
    expect(browser.request.permission).toBe("browser_navigate")
    expect(browser.request.metadata.url).toBe("https://example.com")
    const unknown = normalize("frobnicate", { x: 1 })
    expect(unknown.request.permission).toBe("frobnicate")
    expect(unknown.actionEvidenceComplete).toBe(true)
  })

  test("an unknown tool never borrows a reserved permission name", () => {
    expect(normalize("bash", { CommandLine: "ls" }).request.permission).toBe("antigravity_bash")
    expect(normalize("edit", { x: 1 }).request.permission).toBe("antigravity_edit")
  })

  test("a call without arguments is incomplete", () => {
    const parsed = parse({ ...fixture(), toolCall: { id: "c", name: "invoke_subagent" } })
    if (!parsed.ok) throw new Error(parsed.reason)
    const normalized = normalizeAntigravityToolCall(
      parsed,
      { reviewID: "r", generation: "g", hostVersion: "unknown" },
      { home: HOME },
    )
    expect(normalized.actionEvidenceComplete).toBe(false)
  })
})

describe("decision codec", () => {
  test("maps allow, deny and escalate", () => {
    expect(encodeDecision({ kind: "allow", reason: "fine" })).toEqual({
      decision: "auto_approve",
      reason: "Permission reviewer: fine",
    })
    expect(encodeDecision({ kind: "deny", reason: "no" }).decision).toBe("deny")
    expect(encodeDecision({ kind: "escalate", reason: "unsure" }).decision).toBe("force_ask")
  })

  test("never emits agy's `allow` (it would not approve anything)", () => {
    for (const kind of ["allow", "deny", "escalate"] as const)
      expect(encodeDecision({ kind, reason: "r" }).decision).not.toBe("allow")
  })

  test("bounds the reason to a single line", () => {
    const encoded = encodeDecision({ kind: "deny", reason: `a\nb${"x".repeat(5000)}` })
    expect(encoded.reason).not.toContain("\n")
    expect(encoded.reason.length).toBeLessThanOrEqual(2000)
  })

  test("serializes exactly one JSON object", () => {
    const text = serializeDecision(emergencyDecision("watchdog"))
    expect(text.endsWith("\n")).toBe(true)
    expect(JSON.parse(text)).toEqual({ decision: "deny", reason: "Permission reviewer: watchdog" })
  })
})
