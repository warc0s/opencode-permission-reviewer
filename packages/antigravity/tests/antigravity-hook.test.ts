import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runHook, type RunHookOptions } from "../src/hook.ts"
import { resolveConfig } from "@permission-reviewer/core/config.ts"
import type { SystemOneState } from "@permission-reviewer/core/system-one/review.ts"
import type { ReviewAuditRecord, ReviewerConfig } from "@permission-reviewer/core/types.ts"
import {
  DENY_RESPONSE,
  ESCALATE_RESPONSE,
  fixturePayload,
  installTranscript,
  systemOneResponse,
  withToolCall,
} from "./antigravity-helpers.ts"

let home: string
let workspace: string
let audits: ReviewAuditRecord[]
let calls: SystemOneState[]

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-hook-"))
  workspace = join(home, "workspace")
  mkdirSync(workspace)
  installTranscript(home)
  audits = []
  calls = []
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

const SYSTEM_ONE = { model: "typesafe-ai/jev", escalationMode: "manual" }

function config(overrides: Record<string, unknown> = {}): ReviewerConfig {
  return resolveConfig({ ...SYSTEM_ONE, ...overrides })
}

function input(payload: Record<string, unknown>): RunHookOptions["input"] {
  return { ok: true, text: JSON.stringify(payload) }
}

function run(
  overrides: Partial<RunHookOptions> & { config?: ReviewerConfig; response?: unknown } = {},
) {
  const { config: cfg, response, ...rest } = overrides
  return runHook({
    input: input(fixturePayload(home, workspace)),
    home,
    env: {},
    loadConfig: () => cfg ?? config(),
    invoke: async (state) => {
      calls.push(state)
      return response ?? systemOneResponse()
    },
    evidenceProviders: () => [],
    audit: async (record) => {
      audits.push(record)
    },
    log: () => {},
    ...rest,
  })
}

describe("runHook outcomes", () => {
  test("reviewer allow → auto_approve", async () => {
    const outcome = await run()
    expect(outcome.decision.decision).toBe("auto_approve")
    expect(outcome.result.decisionSource).toBe("system-one-reviewer")
    expect(calls).toHaveLength(1)
  })

  test("reviewer deny → deny with the reason", async () => {
    const outcome = await run({ response: DENY_RESPONSE() })
    expect(outcome.decision.decision).toBe("deny")
    expect(outcome.decision.reason.length).toBeGreaterThan("Permission reviewer: ".length)
  })

  test("reviewer escalate → ask", async () => {
    const outcome = await run({ response: ESCALATE_RESPONSE() })
    expect(outcome.decision.decision).toBe("force_ask")
  })

  test("escalationMode deny turns an escalation into deny", async () => {
    const outcome = await run({
      response: ESCALATE_RESPONSE(),
      config: config({ escalationMode: "deny" }),
    })
    expect(outcome.decision.decision).toBe("deny")
  })

  test("the reviewer sees the exact command, the user's request and the Antigravity prompt", async () => {
    await run()
    const state = calls[0]!
    expect(state.untrustedEvidence).toContain('"command": "echo probe-deny"')
    expect(state.untrustedEvidence).toContain(
      "Run the shell command: echo probe-deny . Then report in one line",
    )
    expect(state.untrustedEvidence).not.toContain("ADDITIONAL_METADATA")
    expect(state.trustedPolicy.reviewer).toContain(
      "Never convert an explicit Antigravity deny into allow.",
    )
    expect(state.trustedPolicy.reviewer).not.toContain("explicit OpenCode deny")
  })

  test("works without a transcript, from the host's last user input", async () => {
    rmSync(join(home, ".gemini"), { recursive: true, force: true })
    const outcome = await run()
    expect(outcome.decision.decision).toBe("auto_approve")
    expect(calls[0]!.untrustedEvidence).toContain("transcript was not used")
  })

  test("a file write runs through the default evidence providers", async () => {
    const payload = withToolCall(fixturePayload(home, workspace), "write_file", {
      Path: "notes.md",
      Content: "hello",
    })
    const outcome = await run({ input: input(payload), evidenceProviders: undefined })
    expect(outcome.decision.decision).toBe("auto_approve")
    expect(calls[0]!.untrustedEvidence).toContain(`"filepath": "${join(workspace, "notes.md")}"`)
    expect(audits[0]!.permission).toBe("edit")
  })
})

describe("deterministic layers run without the model", () => {
  test("emergency brake denies", async () => {
    const payload = withToolCall(fixturePayload(home, workspace), "run_command", {
      CommandLine: "rm -rf /",
    })
    const outcome = await run({ input: input(payload) })
    expect(outcome.decision.decision).toBe("deny")
    expect(outcome.result.decisionSource).toBe("emergency-brake")
    expect(calls).toHaveLength(0)
  })

  test("a declarative deny rule denies in enforce mode", async () => {
    const outcome = await run({
      config: config({
        enforcementMode: "enforce",
        policyRules: [
          {
            id: "no-agy",
            source: "global",
            when: { always: true },
            effect: "deny",
            reason: "frozen workspace",
          },
        ],
      }),
    })
    expect(outcome.decision.decision).toBe("deny")
    expect(outcome.decision.reason).toContain("frozen workspace")
    expect(outcome.result.decisionSource).toBe("deterministic-policy")
    expect(calls).toHaveLength(0)
  })
})

describe("failures never auto-approve", () => {
  test("an OpenCode model without opencode on PATH asks, says how to fix it, and calls no model", async () => {
    const outcome = await run({ config: config({ model: "openai/gpt-6-luna" }) })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(outcome.decision.reason).toContain("`opencode`")
    expect(outcome.decision.reason).toContain("System One model")
    expect(outcome.result.decisionSource).toBe("failure-safe")
    expect(calls).toHaveLength(0)
  })

  test("missing API key asks and names the variable", async () => {
    const outcome = await run({ invoke: undefined })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(outcome.decision.reason).toContain("TYPESAFE_API_KEY")
  })

  test("a key with the wrong shape for its provider asks without calling out", async () => {
    const outcome = await run({
      invoke: undefined,
      env: { LIQUID_API_KEY: "not-a-liquid-key" },
      config: config({ model: "liquid-ai/d1" }),
    })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(outcome.decision.reason).toContain("System One reviewer setup")
    expect(outcome.decision.reason).not.toContain("not-a-liquid-key")
  })

  test("onReviewerFailure deny hardens reviewer failures", async () => {
    const outcome = await run({
      invoke: undefined,
      config: config({ riskPolicy: { onReviewerFailure: "deny" } }),
    })
    expect(outcome.decision.decision).toBe("deny")
  })

  test("a degraded config blocks an approval", async () => {
    const outcome = await run({
      config: config({ configDegraded: ["global config is malformed"] }),
    })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(outcome.decision.reason).toContain("degraded")
  })

  test("incomplete action evidence blocks an approval and says why", async () => {
    const payload = withToolCall(fixturePayload(home, workspace), "run_command", {
      CommandLine: "ls",
      Cwd: "/etc",
    })
    const outcome = await run({ input: input(payload) })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(outcome.decision.reason).toContain("outside the workspace")
  })

  test("a model transport exception asks", async () => {
    const outcome = await run({
      invoke: async () => {
        throw new Error("provider exploded")
      },
    })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(outcome.decision.reason).toContain("provider exploded")
  })

  test("an exception in evidence collection asks", async () => {
    const outcome = await run({
      evidenceProviders: () => {
        throw new Error("collector broke")
      },
    })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(outcome.decision.reason).toContain("collector broke")
  })

  test("a config that cannot be loaded denies", async () => {
    const outcome = await run({
      loadConfig: () => {
        throw new Error("loader broke")
      },
    })
    expect(outcome.decision.decision).toBe("deny")
    expect(calls).toHaveLength(0)
  })

  test.each([
    ["unreadable input", { ok: false as const, reason: "the hook input is not valid UTF-8" }],
    ["invalid JSON", { ok: true as const, text: "{" }],
    ["invalid payload", { ok: true as const, text: JSON.stringify({ hookEventName: "x" }) }],
  ])("%s asks and calls no model", async (_label, hookInput) => {
    const outcome = await run({ input: hookInput })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(outcome.result.decisionSource).toBe("failure-safe")
    expect(calls).toHaveLength(0)
  })

  test("invalid input with escalationMode deny denies", async () => {
    const outcome = await run({
      input: { ok: true, text: "{" },
      config: config({ escalationMode: "deny" }),
    })
    expect(outcome.decision.decision).toBe("deny")
  })

  test("the deadline answers before agy's timeout, without approving", async () => {
    const started = Date.now()
    const outcome = await run({
      hookTimeoutSeconds: 4,
      invoke: () => new Promise(() => {}),
    })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(outcome.decision.reason).toContain("deadline")
    expect(Date.now() - started).toBeLessThan(3_000)
  })

  test("no time left reviews nothing", async () => {
    const outcome = await run({ hookTimeoutSeconds: 3, startedAt: Date.now() - 5_000 })
    expect(outcome.decision.decision).toBe("force_ask")
    expect(calls).toHaveLength(0)
  })
})

describe("audit", () => {
  test("records one antigravity entry per call", async () => {
    await run()
    expect(audits).toHaveLength(1)
    const record = audits[0]!
    expect(record.hostGeneration).toBe("antigravity")
    expect(record.outcome).toBe("allow")
    expect(record.permission).toBe("bash")
    expect(record.nativeAction).toBe("run_command")
    expect(record.sessionID).toBe("d7476a88-2d05-4fa4-a342-6724f27a20c7")
    expect(record.hostRequestID).toBe("call_17478280484895768699")
    expect(record.application).toBe("evaluation-returned")
    expect(record.actionFingerprint).toMatch(/^antigravity:[0-9a-f]{64}$/)
  })

  test("records failures too", async () => {
    await run({ input: { ok: true, text: "{" } })
    expect(audits[0]).toMatchObject({
      hostGeneration: "antigravity",
      outcome: "escalate",
      decisionSource: "failure-safe",
      permission: "unknown",
      application: "human-pending",
    })
  })

  test("writes the configured JSONL file", async () => {
    const path = join(home, "audit", "agy.jsonl")
    await run({ audit: undefined, config: config({ auditPath: path }) })
    const lines = readFileSync(path, "utf8").trim().split("\n")
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!).hostGeneration).toBe("antigravity")
  })

  test("a failing audit does not change the decision", async () => {
    const outcome = await run({
      audit: async () => {
        throw new Error("disk full")
      },
    })
    expect(outcome.decision.decision).toBe("auto_approve")
  })
})
