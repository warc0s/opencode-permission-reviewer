import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  parseInitCommand,
  probeAgyVersion,
  runCli,
  shellQuote,
  writeAll,
  type CliIO,
} from "../src/cli.ts"
import {
  emergencyDecision,
  encodeDecision,
  passthroughDecision,
  serializeDecision,
} from "../src/decision-codec.ts"
import { decideHook, normalizeHookTimeoutSeconds, runHook } from "../src/hook.ts"
import {
  applyPlan,
  DEFAULT_MATCHER,
  HooksChangedError,
  planInstall,
  validateMatcher,
} from "../src/hooks-config.ts"
import { globalHooksPath, projectHooksPath } from "../src/paths.ts"
import { normalizeAntigravityToolCall } from "../src/permission-codec.ts"
import { parseHookPayload } from "../src/hook-payload.ts"
import { KNOWN_RISK_TOOLS, matcherCovers, PASSTHROUGH_TOOLS } from "../src/tool-coverage.ts"
import { setGlobalConfigPathForTests } from "@permission-reviewer/core/config/loader.ts"
import { resolveConfig } from "@permission-reviewer/core/config.ts"
import type { ReviewAuditRecord } from "@permission-reviewer/core/types.ts"
import {
  fixturePayload,
  installTranscript,
  systemOneResponse,
  withToolCall,
} from "./antigravity-helpers.ts"

const CLI = resolve(import.meta.dir, "../src/cli.ts")
const SELF = `${shellQuote(process.execPath)} ${shellQuote(CLI)}`

let home: string
let project: string
let out: string[]
let err: string[]

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-hard-"))
  project = join(home, "repo")
  mkdirSync(project)
  // Bounds doctor's upward search to the temp tree.
  mkdirSync(join(project, ".git"))
  out = []
  err = []
})

afterEach(() => {
  setGlobalConfigPathForTests(undefined)
  rmSync(home, { recursive: true, force: true })
})

function io(overrides: Partial<CliIO> = {}): CliIO {
  return {
    home,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    cwd: project,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    selfCommand: SELF,
    agyVersion: async () => "agy 1.5.21",
    // doctor never runs the real OpenCode in tests.
    openCodeExec: async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: false,
      spawnError: "not run in tests",
    }),
    ...overrides,
  }
}

const cli = (argv: string[], overrides: Partial<CliIO> = {}) => runCli(argv, io(overrides))

function writeHooks(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data))
}

function entry(command: string, timeout: number, matcher = "*", extra: object = {}) {
  return {
    PreToolUse: [{ matcher, hooks: [{ type: "command", command, timeout }] }],
    ...extra,
  }
}

async function doctor(overrides: Partial<CliIO> = {}) {
  out = []
  const code = await cli(["doctor", "--json"], overrides)
  const report = JSON.parse(out.join("")) as {
    checks: Array<{ status: string; name: string; detail: string }>
  }
  return { code, checks: report.checks }
}

const findCheck = (
  checks: Array<{ status: string; name: string; detail: string }>,
  status: string,
  pattern: RegExp,
) => checks.find((check) => check.status === status && pattern.test(check.detail))

// --- A. hook flow -------------------------------------------------------------

describe("A1 reason sanitizing", () => {
  test("strips terminal controls, separators and bidi marks", () => {
    const hostile =
      "cwd \u001b]0;pwned\u0007 \u001b[31mred\u009b2J line\u2028sep\u2029 \u202eevil\u2066x\u200f\u007f"
    for (const decision of [
      encodeDecision({ kind: "deny", reason: hostile }),
      emergencyDecision(hostile),
    ]) {
      expect(decision.reason).not.toMatch(
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f]/,
      )
      expect(decision.reason).toContain("red")
      expect(serializeDecision(decision).trim().split("\n")).toHaveLength(1)
    }
  })

  test("redacts secrets in the reason", () => {
    const token = `ghp_${"a".repeat(36)}`
    const decision = encodeDecision({ kind: "escalate", reason: `transport failed: ${token}` })
    expect(decision.reason).not.toContain(token)
    expect(decision.reason).toContain("[REDACTED:github]")
  })
})

describe("A2 hook timeout normalization", () => {
  test.each([Number.NaN, Number.POSITIVE_INFINITY, 1e9, -5, 0, 2.5])(
    "%p falls back to agy's 30 s default, so the deadline still applies",
    async (value) => {
      expect(normalizeHookTimeoutSeconds(value)).toBe(30)
      const workspace = join(home, "ws")
      mkdirSync(workspace)
      let calls = 0
      const outcome = await runHook({
        input: { ok: true, text: JSON.stringify(fixturePayload(home, workspace)) },
        home,
        env: {},
        hookTimeoutSeconds: value,
        // 28 s into a 30 s hook: no time is left to review.
        startedAt: Date.now() - 28_000,
        loadConfig: () => resolveConfig({ model: "typesafe-ai/jev", escalationMode: "manual" }),
        invoke: () => {
          calls++
          return new Promise(() => {})
        },
        evidenceProviders: () => [],
        audit: null,
        log: () => {},
      })
      expect(outcome.decision.decision).toBe("force_ask")
      expect(calls).toBe(0)
    },
    5_000,
  )

  test("valid values are kept", () => {
    expect(normalizeHookTimeoutSeconds(1)).toBe(1)
    expect(normalizeHookTimeoutSeconds(3600)).toBe(3600)
    expect(normalizeHookTimeoutSeconds(undefined)).toBe(30)
  })
})

describe("A3 decision that cannot be written", () => {
  test("writeAll reports failures and retries a full pipe", () => {
    const epipe = Object.assign(new Error("broken pipe"), { code: "EPIPE" })
    expect(
      writeAll(1, "x", () => {
        throw epipe
      }),
    ).toBe(false)
    let attempts = 0
    const flaky = (_fd: number, _data: Buffer, _offset: number, length: number) => {
      if (attempts++ === 0) throw Object.assign(new Error("again"), { code: "EAGAIN" })
      return length
    }
    expect(writeAll(1, "decision", flaky)).toBe(true)
  })

  async function shell(script: string) {
    const workspace = join(home, "ws")
    mkdirSync(workspace, { recursive: true })
    const payload = join(home, "payload.json")
    writeFileSync(payload, JSON.stringify(fixturePayload(home, workspace)))
    const child = Bun.spawn(["bash", "-c", script, "hook-test", process.execPath, CLI, payload], {
      cwd: home,
      // A fixed system PATH: never a user-installed `opencode` that could reach a
      // real background service and spend a model call.
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { stdout, stderr, code }
  }

  test("closed stdout: non-zero exit (agy blocks the call)", async () => {
    const result = await shell('"$1" "$2" hook <"$3" >&-; echo "exit=$?"')
    expect(result.stdout.trim()).toMatch(/^exit=\d+$/)
    expect(result.stdout.trim()).not.toBe("exit=0")
  })

  test("reader gone (EPIPE): non-zero exit", async () => {
    const result = await shell(
      '"$1" "$2" hook <"$3" | (exec 0<&-; exit 0); echo "exit=${PIPESTATUS[0]}"',
    )
    expect(result.stdout.trim()).toMatch(/^exit=\d+$/)
    expect(result.stdout.trim()).not.toBe("exit=0")
  })

  test("normal path: exit 0 with exactly one JSON line", async () => {
    const result = await shell('"$1" "$2" hook --hook-timeout 20 <"$3"; echo "exit=$?"')
    const lines = result.stdout.trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    expect(lines[1]).toBe("exit=0")
    const decision = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(Object.keys(decision).sort()).toEqual(["decision", "reason"])
  })
})

describe("A4 watchdog audit", () => {
  test("the watchdog's deny leaves an audit record", async () => {
    // stdin never closes: the watchdog answers before the input timeout.
    const child = Bun.spawn([process.execPath, CLI, "hook", "--hook-timeout", "1"], {
      cwd: home,
      // A fixed system PATH: never a user-installed `opencode` that could reach a
      // real background service and spend a model call.
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    child.stdin.end()
    expect(code).toBe(0)
    const decision = JSON.parse(stdout) as { decision: string; reason: string }
    expect(decision.decision).toBe("deny")
    expect(decision.reason).toContain("hook timeout")
    const audits = findFiles(home, ".jsonl")
    expect(audits).toHaveLength(1)
    const record = JSON.parse(readFileSync(audits[0]!, "utf8").trim()) as ReviewAuditRecord
    expect(record).toMatchObject({
      hostGeneration: "antigravity",
      outcome: "deny",
      decisionSource: "failure-safe",
    })
    expect(record.reason).toContain("hook timeout")
  })
})

function findFiles(root: string, suffix: string): string[] {
  const found: string[] = []
  for (const name of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, name.name)
    if (name.isDirectory()) found.push(...findFiles(path, suffix))
    else if (name.name.endsWith(suffix)) found.push(path)
  }
  return found
}

// --- B. init / uninstall / doctor ----------------------------------------------

describe("B1 doctor verifies what a registration runs", () => {
  const configure = () => {
    const global = join(home, "agy-global.jsonc")
    writeFileSync(global, JSON.stringify({ model: "typesafe-ai/jev" }))
    setGlobalConfigPathForTests(global)
  }
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", TYPESAFE_API_KEY: "k" }

  test("a registration init wrote passes", async () => {
    configure()
    expect(await cli(["init"])).toBe(0)
    const { code, checks } = await doctor({ env })
    expect(checks.filter((check) => check.status !== "ok")).toEqual([])
    expect(code).toBe(0)
  })

  test("a missing executable or script fails", async () => {
    configure()
    writeHooks(globalHooksPath(home), {
      "permission-reviewer": entry(
        `'/nonexistent/bun' ${shellQuote(CLI)} hook --hook-timeout 40`,
        40,
      ),
    })
    let result = await doctor({ env })
    expect(result.code).toBe(1)
    expect(findCheck(result.checks, "fail", /\/nonexistent\/bun does not exist/)).toBeDefined()
    writeHooks(globalHooksPath(home), {
      "permission-reviewer": entry(
        `${shellQuote(process.execPath)} '/gone/cli.ts' hook --hook-timeout 40`,
        40,
      ),
    })
    result = await doctor({ env })
    expect(result.code).toBe(1)
    expect(findCheck(result.checks, "fail", /\/gone\/cli\.ts does not exist/)).toBeDefined()
  })

  test("no hook subcommand, a timeout mismatch, a narrow matcher fail", async () => {
    configure()
    writeHooks(globalHooksPath(home), {
      "permission-reviewer": entry(`${SELF} doctor --hook-timeout 40`, 40),
    })
    let result = await doctor({ env })
    expect(findCheck(result.checks, "fail", /does not run the hook subcommand/)).toBeDefined()
    writeHooks(globalHooksPath(home), {
      "permission-reviewer": entry(`${SELF} hook --hook-timeout 400`, 40),
    })
    result = await doctor({ env })
    expect(result.code).toBe(1)
    expect(findCheck(result.checks, "fail", /--hook-timeout \(400s\) is longer/)).toBeDefined()
    writeHooks(globalHooksPath(home), {
      "permission-reviewer": entry(`${SELF} hook --hook-timeout 40`, 40, "^read_file$"),
    })
    result = await doctor({ env })
    expect(result.code).toBe(1)
    expect(
      findCheck(result.checks, "fail", /does not match run_command, write_file, edit_file/),
    ).toBeDefined()
  })

  test("disabled entries, custom commands and partial matchers warn", async () => {
    configure()
    writeHooks(globalHooksPath(home), {
      "permission-reviewer": {
        ...entry(
          "cd /x && reviewer hook --hook-timeout 40",
          40,
          "^(run_command|write_file|edit_file)$",
        ),
        enabled: false,
      },
    })
    const { checks } = await doctor({ env })
    expect(findCheck(checks, "warn", /"enabled": false/)).toBeDefined()
    expect(findCheck(checks, "warn", /custom command, not verified/)).toBeDefined()
    // C3: a custom matcher that leaves known risk tools out is reported.
    expect(findCheck(checks, "warn", /leaves .*send_command_input.* unreviewed/)).toBeDefined()
  })

  test("an unexpected shape still fails", async () => {
    writeHooks(globalHooksPath(home), { "permission-reviewer": { PreToolUse: "x" } })
    const { checks } = await doctor()
    expect(findCheck(checks, "fail", /unexpected shape/)).toBeDefined()
  })

  test("parses the command form init writes", () => {
    expect(parseInitCommand(`'/a b/bun' '/it'\\''s/cli.ts' hook --hook-timeout 9`)).toEqual({
      executable: "/a b/bun",
      script: "/it's/cli.ts",
    })
    expect(parseInitCommand("antigravity-permission-reviewer hook --hook-timeout 9")).toEqual({
      executable: "antigravity-permission-reviewer",
    })
    expect(parseInitCommand("env X=1 bun cli.ts hook --hook-timeout 9")).toBeUndefined()
    expect(parseInitCommand("bun $(evil) hook --hook-timeout 9")).toBeUndefined()
  })
})

describe("B2 every location agy reads", () => {
  test("finds registrations in other folder variants and parents, and flags duplicates", async () => {
    const sub = join(project, "pkg")
    mkdirSync(sub)
    const register = (path: string) =>
      writeHooks(path, { "permission-reviewer": entry(`${SELF} hook --hook-timeout 40`, 40) })
    register(globalHooksPath(home))
    register(join(project, ".agent", "hooks.json"))
    register(join(sub, "_agents", "hooks.json"))
    // Above the repository root: agy does not look there.
    register(join(home, ".agents", "hooks.json"))
    const { checks } = await doctor({ cwd: sub })
    const duplicate = checks.find((check) => check.name === "duplicate registration")
    expect(duplicate?.status).toBe("warn")
    expect(duplicate?.detail).toContain("registered 3 times")
    expect(duplicate?.detail).not.toContain(join(home, ".agents"))
    const unmanaged = checks.filter((check) => check.name === "unmanaged registration")
    expect(unmanaged.map((check) => check.detail).join("\n")).toContain(join(project, ".agent"))
    expect(unmanaged.map((check) => check.detail).join("\n")).toContain(join(sub, "_agents"))
  })

  test("uninstall --project removes the key from any folder variant", async () => {
    const legacy = join(project, "_agent", "hooks.json")
    writeHooks(legacy, {
      other: { PreToolUse: [] },
      "permission-reviewer": entry(`${SELF} hook --hook-timeout 40`, 40),
    })
    expect(await cli(["uninstall", "--project"])).toBe(0)
    expect(out.join("")).toContain(`removed the reviewer hook from ${legacy}`)
    expect(JSON.parse(readFileSync(legacy, "utf8"))).toEqual({ other: { PreToolUse: [] } })
    out = []
    expect(await cli(["uninstall", "--project"])).toBe(0)
    expect(out.join("")).toContain("also checked")
  })
})

describe("B3 agy version probe", () => {
  const stub = (body: string) => {
    const path = join(home, `agy-stub-${Math.random().toString(16).slice(2)}`)
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }

  test("a descendant holding stdout does not stall it", async () => {
    const started = Date.now()
    const version = await probeAgyVersion(stub('sleep 5 &\necho "agy 9.9.9"'), 3_000)
    expect(version).toBe("agy 9.9.9")
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  test("a hung agy resolves at the deadline and is killed", async () => {
    const started = Date.now()
    expect(await probeAgyVersion(stub("exec sleep 30"), 300)).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  test("a missing agy resolves undefined", async () => {
    expect(await probeAgyVersion(join(home, "no-such-agy"), 1_000)).toBeUndefined()
  })
})

describe("B4 init keeps the user's content in the reviewer entry", () => {
  test("refuses to drop it, shows it in --dry-run, replaces it only with --force", async () => {
    const path = globalHooksPath(home)
    const theirs = entry("old hook", 30, "*", {
      PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "log" }] }],
    })
    writeHooks(path, { "permission-reviewer": theirs })
    const before = readFileSync(path, "utf8")
    expect(await cli(["init"])).toBe(1)
    expect(err.join("")).toContain("PostToolUse")
    expect(err.join("")).toContain("--force")
    expect(readFileSync(path, "utf8")).toBe(before)

    out = []
    expect(await cli(["init", "--dry-run"])).toBe(1)
    const plan = JSON.parse(out.join("")) as Record<string, unknown>
    expect(plan).toMatchObject({ dryRun: true, requiresForce: true, wouldDiscard: ["PostToolUse"] })
    expect(out.join("")).not.toContain('"log"')
    expect(readFileSync(path, "utf8")).toBe(before)

    expect(await cli(["init", "--force"])).toBe(0)
    const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>
    expect(Object.keys(data["permission-reviewer"]!)).toEqual(["PreToolUse"])
    out = []
    expect(await cli(["init"])).toBe(0)
    expect(out.join("")).toContain("already up to date")
  })

  test("extra hooks in our group count as foreign content", () => {
    const path = globalHooksPath(home)
    writeHooks(path, {
      "permission-reviewer": {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              { type: "command", command: "a", timeout: 5 },
              { type: "command", command: "b" },
            ],
          },
        ],
      },
    })
    const plan = planInstall(path, { matcher: "*", command: "c", timeout: 5 })
    expect(plan.action).toBe("refuse")
    expect(plan.action === "refuse" && plan.discarded).toEqual(["PreToolUse[0].hooks[1]"])
  })
})

describe("B5 concurrent writes and read-only files", () => {
  test("aborts without writing when the file changed after planning", () => {
    const path = globalHooksPath(home)
    writeHooks(path, { other: {} })
    const plan = planInstall(path, { matcher: "*", command: "x hook", timeout: 5 })
    writeFileSync(path, JSON.stringify({ other: {}, added: {} }))
    expect(() => applyPlan(plan)).toThrow(HooksChangedError)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ other: {}, added: {} })
    expect(readdirSync(dirname(path))).toEqual(["hooks.json"])
  })

  test("does not replace a file created after planning", () => {
    const path = globalHooksPath(home)
    const plan = planInstall(path, { matcher: "*", command: "x hook", timeout: 5 })
    writeHooks(path, { raced: {} })
    expect(() => applyPlan(plan)).toThrow(HooksChangedError)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ raced: {} })
  })

  test.skipIf(process.getuid?.() === 0)(
    "a read-only hooks.json is replaced only with --force",
    async () => {
      const path = globalHooksPath(home)
      writeHooks(path, { other: {} })
      chmodSync(path, 0o444)
      expect(await cli(["init"])).toBe(1)
      expect(err.join("")).toContain("not writable")
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ other: {} })
      expect(await cli(["init", "--force"])).toBe(0)
      expect(statSync(path).mode & 0o777).toBe(0o444)
      expect(Object.keys(JSON.parse(readFileSync(path, "utf8")) as object)).toContain(
        "permission-reviewer",
      )
    },
  )
})

describe("B6 matchers agy's RE2 accepts", () => {
  test.each(["^(?!read_file).*", "(?<=x)y", "(run)\\1", "(?<n>a)\\k<n>"])(
    "rejects %p",
    async (matcher) => {
      expect(validateMatcher(matcher)).toContain("RE2")
      expect(await cli(["init", "--matcher", matcher])).toBe(1)
      expect(existsSync(globalHooksPath(home))).toBe(false)
    },
  )

  test("warns about JS named groups and matchers that match no known tool", async () => {
    expect(await cli(["init", "--matcher", "(?<all>.*)"])).toBe(0)
    expect(err.join("")).toContain("(?P<name>")
    err = []
    expect(await cli(["init", "--matcher", "^nothing_known$"])).toBe(0)
    expect(err.join("")).toContain("matches none of the known agy tools")
  })

  test('"*" and "" both mean every tool; an escaped paren is not a lookahead', () => {
    expect(validateMatcher("*")).toBeUndefined()
    expect(validateMatcher("")).toBeUndefined()
    expect(validateMatcher("\\(?=x")).toBeUndefined()
    expect(validateMatcher("[(?=]x")).toBeUndefined()
  })
})

describe("B7 rewrites that would change other hooks", () => {
  test.each([
    ["a duplicate top-level key", '{"a": {"x": 1}, "a": {"x": 2}}'],
    ["a duplicate nested key", '{"a": {"x": 1, "x": 2}}'],
    ["an integer beyond 2^53", '{"a": {"timeout": 12345678901234567890}}'],
    ["an out-of-range number", '{"a": {"timeout": 1e400}}'],
  ])("refuses %s", async (_label, text) => {
    const path = globalHooksPath(home)
    writeHooks(path, text)
    expect(await cli(["init"])).toBe(1)
    expect(err.join("")).toContain("cannot be rewritten")
    expect(readFileSync(path, "utf8")).toBe(text)
  })

  test("uninstall refuses too", async () => {
    const path = globalHooksPath(home)
    const text = `{"a": {"t": 1e400}, "permission-reviewer": ${JSON.stringify(entry("x", 5))}}`
    writeHooks(path, text)
    expect(await cli(["uninstall"])).toBe(1)
    expect(readFileSync(path, "utf8")).toBe(text)
  })

  test("lossy content inside the reviewer's own entry does not block", async () => {
    const path = globalHooksPath(home)
    writeHooks(
      path,
      `{"permission-reviewer": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": "x", "timeout": 1e400}]}]}}`,
    )
    expect(await cli(["init"])).toBe(0)
  })
})

// --- C. tool coverage -------------------------------------------------------------

describe("C1 fail-closed matcher with a read-only passthrough", () => {
  let workspace: string
  let calls: number
  let audits: ReviewAuditRecord[]
  beforeEach(() => {
    workspace = join(home, "ws")
    mkdirSync(workspace)
    installTranscript(home)
    calls = 0
    audits = []
  })

  const decide = (name: string, args: unknown, loadThrows = false) =>
    decideHook({
      input: {
        ok: true,
        text: JSON.stringify(withToolCall(fixturePayload(home, workspace), name, args)),
      },
      home,
      env: {},
      loadConfig: () => {
        if (loadThrows) throw new Error("config must not be loaded")
        return resolveConfig({ model: "typesafe-ai/jev", escalationMode: "manual" })
      },
      invoke: async () => {
        calls++
        return systemOneResponse()
      },
      evidenceProviders: () => [],
      audit: async (record) => {
        audits.push(record)
      },
      log: () => {},
    })

  test("the default matcher is every tool", () => {
    expect(DEFAULT_MATCHER).toBe("*")
    for (const tool of KNOWN_RISK_TOOLS)
      expect(matcherCovers(DEFAULT_MATCHER, tool.sample)).toBe(true)
  })

  test.each([...PASSTHROUGH_TOOLS])("%s is handed back to agy without a review", async (tool) => {
    const decision = await decide(tool, { Path: "README.md" }, true)
    expect(decision.decision).toBe("allow")
    expect(calls).toBe(0)
    expect(audits).toHaveLength(0)
  })

  test("unknown and renamed tools are reviewed", async () => {
    for (const tool of ["frobnicate", "read_file2", "Read_File", "view_file_and_delete"]) {
      const decision = await decide(tool, { x: 1 })
      expect(decision.decision).not.toBe("allow")
    }
    expect(calls).toBe(4)
    expect(audits).toHaveLength(4)
  })

  test("an invalid payload is never a passthrough", async () => {
    const decision = await decide("read_file", "not json")
    expect(decision.decision).not.toBe("allow")
    const garbage = await decideHook({
      input: { ok: true, text: '{"toolCall": {"name": "read_file"}}' },
      home,
      env: {},
      loadConfig: () => resolveConfig({}),
      audit: null,
      log: () => {},
    })
    expect(garbage.decision).not.toBe("allow")
  })

  test("only the passthrough can produce allow", () => {
    for (const kind of ["allow", "deny", "escalate"] as const)
      expect(encodeDecision({ kind, reason: "r" }).decision).not.toBe("allow")
    expect(emergencyDecision("x").decision).toBe("deny")
    for (const tool of ["run_command", "frobnicate", "", "read_file "])
      expect(passthroughDecision(tool)).toBeUndefined()
    expect(passthroughDecision("read_file")?.decision).toBe("allow")
  })
})

describe("C2 send_command_input", () => {
  test("is reviewed and never approved automatically", async () => {
    const workspace = join(home, "ws")
    mkdirSync(workspace)
    installTranscript(home)
    const payload = withToolCall(fixturePayload(home, workspace), "send_command_input", {
      CommandId: "abc",
      Input: "y\n",
    })
    const parsed = parseHookPayload(JSON.stringify(payload))
    if (!parsed.ok) throw new Error(parsed.reason)
    const normalized = normalizeAntigravityToolCall(
      parsed,
      { reviewID: "r", generation: "g", hostVersion: "unknown" },
      { home },
    )
    expect(normalized.actionEvidenceComplete).toBe(false)
    expect(normalized.incompleteReasons.join(" ")).toContain("already running process")
    let calls = 0
    const decision = await decideHook({
      input: { ok: true, text: JSON.stringify(payload) },
      home,
      env: {},
      loadConfig: () => resolveConfig({ model: "typesafe-ai/jev", escalationMode: "manual" }),
      invoke: async () => {
        calls++
        return systemOneResponse()
      },
      evidenceProviders: () => [],
      audit: null,
      log: () => {},
    })
    expect(decision.decision).toBe("force_ask")
    expect(decision.reason).toContain("already running process")
    expect(calls).toBe(1)
  })
})

test("project init still writes the managed location", async () => {
  expect(await cli(["init", "--project"])).toBe(0)
  expect(existsSync(projectHooksPath(project))).toBe(true)
})
