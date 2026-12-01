import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Readable } from "node:stream"
import {
  hookTimeoutFor,
  parseHookArgs,
  readBoundedInput,
  runCli,
  shellQuote,
  type CliIO,
} from "../src/cli.ts"
import { DEFAULT_MATCHER } from "../src/hooks-config.ts"
import { globalHooksPath, projectHooksPath } from "../src/paths.ts"
import { setGlobalConfigPathForTests } from "@permission-reviewer/core/config/loader.ts"
import { DEFAULT_CONFIG, reviewBudgetMs } from "@permission-reviewer/core/config.ts"
import { fixturePayload, installTranscript, withToolCall } from "./antigravity-helpers.ts"

let home: string
let project: string
let out: string[]
let err: string[]

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-cli-"))
  project = join(home, "repo")
  mkdirSync(project)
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
    env: {},
    cwd: project,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    selfCommand: "'/usr/bin/bun' '/opt/reviewer/cli.ts'",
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
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
const expectedTimeout = hookTimeoutFor(DEFAULT_CONFIG)

describe("init", () => {
  test("registers the hook in the global hooks.json with a derived timeout", async () => {
    expect(await cli(["init"])).toBe(0)
    const path = globalHooksPath(home)
    expect(readJson(path)).toEqual({
      "permission-reviewer": {
        PreToolUse: [
          {
            matcher: DEFAULT_MATCHER,
            hooks: [
              {
                type: "command",
                command: `'/usr/bin/bun' '/opt/reviewer/cli.ts' hook --hook-timeout ${expectedTimeout}`,
                timeout: expectedTimeout,
              },
            ],
          },
        ],
      },
    })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(expectedTimeout * 1000).toBeGreaterThan(reviewBudgetMs(DEFAULT_CONFIG))
    // The default model cannot review agy calls: init says so.
    expect(err.join("")).toContain("System One")
  })

  test("is idempotent", async () => {
    expect(await cli(["init"])).toBe(0)
    const first = readFileSync(globalHooksPath(home), "utf8")
    out = []
    expect(await cli(["init"])).toBe(0)
    expect(out.join("")).toContain("already up to date")
    expect(readFileSync(globalHooksPath(home), "utf8")).toBe(first)
  })

  test("merges without touching other hooks and keeps the file mode", async () => {
    const path = globalHooksPath(home)
    mkdirSync(dirname(path), { recursive: true })
    const other = {
      formatter: {
        PostToolUse: [{ matcher: "write_file", hooks: [{ type: "command", command: "fmt" }] }],
      },
    }
    writeFileSync(path, JSON.stringify(other))
    chmodSync(path, 0o640)
    expect(await cli(["init", "--matcher", "^run_command$", "--timeout", "90"])).toBe(0)
    const data = readJson(path)
    expect(data.formatter).toEqual(other.formatter)
    expect(JSON.stringify(data["permission-reviewer"])).toContain("^run_command$")
    expect(JSON.stringify(data["permission-reviewer"])).toContain("--hook-timeout 90")
    expect(statSync(path).mode & 0o777).toBe(0o640)
    expect(out.join("")).toContain("other hooks left untouched: formatter")
    // Re-running with a different matcher updates only our entry (the
    // default now matches every tool).
    expect(await cli(["init"])).toBe(0)
    expect(readJson(path).formatter).toEqual(other.formatter)
    expect(JSON.stringify(readJson(path)["permission-reviewer"])).toContain('"matcher":"*"')
  })

  test("refuses to overwrite malformed JSON, non-objects and symlinks", async () => {
    const path = globalHooksPath(home)
    mkdirSync(dirname(path), { recursive: true })
    for (const content of ["{ not json", "[]", '"x"']) {
      writeFileSync(path, content)
      expect(await cli(["init"])).toBe(1)
      expect(readFileSync(path, "utf8")).toBe(content)
    }
    rmSync(path)
    const target = join(home, "real-hooks.json")
    writeFileSync(target, "{}")
    symlinkSync(target, path)
    expect(await cli(["init"])).toBe(1)
    expect(readFileSync(target, "utf8")).toBe("{}")
    expect(err.join("")).toContain("symlink")
  })

  test("--project writes <dir>/.agents/hooks.json", async () => {
    expect(await cli(["init", "--project"])).toBe(0)
    expect(existsSync(projectHooksPath(project))).toBe(true)
    expect(existsSync(globalHooksPath(home))).toBe(false)
    const other = join(home, "other")
    mkdirSync(other)
    expect(await cli(["init", "--project", "--directory", other])).toBe(0)
    expect(existsSync(projectHooksPath(other))).toBe(true)
  })

  test("--dry-run prints the plan, writes nothing and never echoes other hooks", async () => {
    const path = globalHooksPath(home)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ secrets: { PreToolUse: [{ command: "TOKEN=abc x" }] } }))
    expect(await cli(["init", "--dry-run"])).toBe(0)
    const plan = JSON.parse(out.join("")) as Record<string, unknown>
    expect(plan).toMatchObject({ command: "init", dryRun: true, action: "add", path })
    expect(plan.preservedEntries).toEqual(["secrets"])
    expect(out.join("")).not.toContain("TOKEN=abc")
    expect(readJson(path)).toEqual({ secrets: { PreToolUse: [{ command: "TOKEN=abc x" }] } })
  })

  test("rejects an invalid matcher or timeout", async () => {
    expect(await cli(["init", "--matcher", "("])).toBe(1)
    expect(await cli(["init", "--timeout", "0"])).toBe(2)
    expect(await cli(["init", "--timeout", "abc"])).toBe(2)
    expect(existsSync(globalHooksPath(home))).toBe(false)
  })

  test("derives the timeout from the trusted review budget", async () => {
    const global = join(home, "agy-global.jsonc")
    writeFileSync(global, JSON.stringify({ model: "typesafe-ai/jev", reviewBudgetMs: 20_000 }))
    setGlobalConfigPathForTests(global)
    expect(await cli(["init"])).toBe(0)
    const entry = JSON.stringify(readJson(globalHooksPath(home)))
    expect(entry).toContain('"timeout":25')
    expect(err.join("")).toContain("TYPESAFE_API_KEY is not set")
  })
})

describe("uninstall", () => {
  test("removes only the reviewer entry and is idempotent", async () => {
    const path = globalHooksPath(home)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ other: { PreToolUse: [] } }))
    await cli(["init"])
    out = []
    expect(await cli(["uninstall"])).toBe(0)
    expect(readJson(path)).toEqual({ other: { PreToolUse: [] } })
    expect(out.join("")).toContain("removed")
    out = []
    expect(await cli(["uninstall"])).toBe(0)
    expect(out.join("")).toContain("not registered")
    expect(readJson(path)).toEqual({ other: { PreToolUse: [] } })
  })

  test("is a no-op without a hooks file and refuses malformed ones", async () => {
    expect(await cli(["uninstall"])).toBe(0)
    expect(existsSync(globalHooksPath(home))).toBe(false)
    const path = projectHooksPath(project)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "{ broken")
    expect(await cli(["uninstall", "--project"])).toBe(1)
    expect(readFileSync(path, "utf8")).toBe("{ broken")
  })

  test("--dry-run leaves the file alone", async () => {
    await cli(["init"])
    const before = readFileSync(globalHooksPath(home), "utf8")
    expect(await cli(["uninstall", "--dry-run"])).toBe(0)
    expect(readFileSync(globalHooksPath(home), "utf8")).toBe(before)
  })
})

describe("doctor", () => {
  test("reports every problem of an unconfigured install", async () => {
    expect(await cli(["doctor", "--json"], { agyVersion: async () => undefined })).toBe(1)
    const report = JSON.parse(out.join("")) as { checks: Array<{ status: string; name: string }> }
    const failed = report.checks.filter((check) => check.status === "fail").map((c) => c.name)
    // The default model runs through OpenCode, which is not on this PATH.
    expect(failed).toEqual(["registration", "opencode"])
    expect(report.checks.find((check) => check.name === "agy")?.status).toBe("warn")
  })

  test("passes with a registered hook, a System One model and its API key, never printing it", async () => {
    const global = join(home, "agy-global.jsonc")
    writeFileSync(global, JSON.stringify({ model: "typesafe-ai/jev" }))
    setGlobalConfigPathForTests(global)
    // doctor now verifies the registered executable and script exist, so the
    // registration must point at real ones.
    const selfCommand = `${shellQuote(process.execPath)} ${shellQuote(resolve(import.meta.dir, "../src/cli.ts"))}`
    await cli(["init"], { selfCommand })
    out = []
    const code = await cli(["doctor"], { env: { TYPESAFE_API_KEY: "sk-secret-value-123" } })
    const text = out.join("")
    expect(code).toBe(0)
    expect(text).toContain("TYPESAFE_API_KEY is set")
    expect(text).toContain("agy 1.5.21")
    expect(text).not.toContain("sk-secret-value-123")
  })

  test("flags a missing key, a degraded config and a short timeout", async () => {
    const global = join(home, "agy-global.jsonc")
    writeFileSync(global, "{ malformed")
    setGlobalConfigPathForTests(global)
    await cli(["init", "--timeout", "5"])
    out = []
    expect(await cli(["doctor", "--json"])).toBe(1)
    const report = JSON.parse(out.join("")) as { checks: Array<{ status: string; name: string }> }
    const byName = Object.fromEntries(report.checks.map((check) => [check.name, check.status]))
    expect(byName["config layers"]).toBe("fail")
    expect(byName["global hook timeout"]).toBe("warn")
  })
})

describe("hook process helpers", () => {
  test("parses --hook-timeout", () => {
    expect(parseHookArgs([])).toEqual({ ok: true, timeoutSeconds: 30 })
    expect(parseHookArgs(["--hook-timeout", "125"])).toEqual({ ok: true, timeoutSeconds: 125 })
    expect(parseHookArgs(["--hook-timeout", "0"]).ok).toBe(false)
    expect(parseHookArgs(["--hook-timeout", "1.5"]).ok).toBe(false)
    expect(parseHookArgs(["--bogus"]).ok).toBe(false)
  })

  test("bounds stdin by size, time and encoding", async () => {
    expect(await readBoundedInput(Readable.from([Buffer.from('{"a":1}')]), 100, 1_000)).toEqual({
      ok: true,
      text: '{"a":1}',
    })
    const big = await readBoundedInput(
      Readable.from([Buffer.alloc(80), Buffer.alloc(80)]),
      100,
      1_000,
    )
    expect(big.ok).toBe(false)
    const invalid = await readBoundedInput(Readable.from([Buffer.from([0xff, 0xfe])]), 100, 1_000)
    expect(invalid).toEqual({ ok: false, reason: "the hook input is not valid UTF-8" })
    const never = (async function* () {
      await new Promise(() => {})
      yield Buffer.alloc(0)
    })()
    expect(await readBoundedInput(never, 100, 50)).toEqual({
      ok: false,
      reason: "the hook input was not received in time",
    })
  })

  test("quotes shell arguments", () => {
    expect(shellQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`)
  })
})

describe("hook process", () => {
  const CLI = resolve(import.meta.dir, "../src/cli.ts")

  async function spawnHook(stdin: string, args: string[] = []) {
    const child = Bun.spawn([process.execPath, CLI, "hook", ...args], {
      cwd: home,
      // Only a temp HOME and PATH: no API keys, no real config, no network.
      // A fixed system PATH: never a user-installed `opencode` that could reach a
      // real background service and spend a model call.
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      stdin: new Blob([stdin]),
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

  function decisionOf(stdout: string) {
    expect(stdout.endsWith("\n")).toBe(true)
    expect(stdout.trim().split("\n")).toHaveLength(1)
    const parsed = JSON.parse(stdout) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(["decision", "reason"])
    return parsed
  }

  test("valid payload: one decision on stdout, exit 0, audit under the temp HOME", async () => {
    const workspace = join(home, "ws")
    mkdirSync(workspace)
    installTranscript(home)
    const result = await spawnHook(JSON.stringify(fixturePayload(home, workspace)), [
      "--hook-timeout",
      "20",
    ])
    expect(result.code).toBe(0)
    const decision = decisionOf(result.stdout)
    // The default model cannot run in a hook: a human decides.
    expect(decision.decision).toBe("force_ask")
    const audit = join(home, ".local", "share", "permission-reviewer", "audit.jsonl")
    expect(JSON.parse(readFileSync(audit, "utf8").trim()).hostGeneration).toBe("antigravity")
  })

  test("emergency brake through the real process", async () => {
    const workspace = join(home, "ws")
    mkdirSync(workspace)
    const payload = withToolCall(fixturePayload(home, workspace), "run_command", {
      CommandLine: "rm -rf --no-preserve-root /",
    })
    const result = await spawnHook(JSON.stringify(payload))
    expect(result.code).toBe(0)
    expect(decisionOf(result.stdout).decision).toBe("deny")
  })

  test.each([
    ["garbage", "this is not json"],
    ["empty", ""],
    ["wrong event", JSON.stringify({ hookEventName: "PostToolUse" })],
  ])(
    "invalid stdin (%s): still exactly one decision, never auto_approve",
    async (_label, stdin) => {
      const result = await spawnHook(stdin)
      expect(result.code).toBe(0)
      const decision = decisionOf(result.stdout)
      expect(["force_ask", "deny"]).toContain(decision.decision as string)
    },
  )

  test("invalid arguments: still one decision", async () => {
    const result = await spawnHook("{}", ["--hook-timeout", "nope"])
    expect(result.code).toBe(0)
    expect(["force_ask", "deny"]).toContain(decisionOf(result.stdout).decision as string)
  })
})
