import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import {
  describeConfigLayers,
  globalConfigPath,
  loadResolvedConfig,
  neutralProjectConfigPath,
  projectConfigPath,
  setGlobalConfigPathForTests,
  setSharedConfigPathForTests,
  sharedConfigPath,
} from "../src/config/loader.ts"
import { DEFAULT_CONFIG, resolveConfig } from "../src/config.ts"
import {
  ANTIGRAVITY,
  HARNESS_FAMILIES,
  OPENCODE_V1,
  OPENCODE_V2,
  harnessProfile,
  sharedConfigPath as realSharedConfigPath,
  type HarnessProfile,
} from "../src/core/harness.ts"
import { DEFAULT_AUDIT_PATH, readAuditSummary, resolveAuditPath } from "../src/audit.ts"
import { evaluateReview } from "../src/core/review-engine.ts"
import { evaluatePolicy } from "../src/policy/policy-engine.ts"
import { REVIEWER_SYSTEM_PROMPT } from "../src/policy.ts"
import { reviewerSystemPrompt } from "../src/policy/harness-prompt.ts"
import type { ReviewEnvelope } from "../src/types.ts"
import { request } from "./helpers.ts"

let root: string
let sharedPath: string
let globalPath: string
let project: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "reviewer-harness-cfg-"))
  sharedPath = join(root, "home", ".config", "permission-reviewer", "config.jsonc")
  globalPath = join(root, "home", "harness-global.jsonc")
  project = join(root, "project")
  mkdirSync(project, { recursive: true })
  setSharedConfigPathForTests(sharedPath)
  setGlobalConfigPathForTests(globalPath)
})

afterEach(() => {
  setSharedConfigPathForTests(undefined)
  setGlobalConfigPathForTests(undefined)
  rmSync(root, { recursive: true, force: true })
})

function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value))
}

const writeShared = (value: unknown) => write(sharedPath, value)
const writeGlobal = (value: unknown) => write(globalPath, value)
const writeNeutral = (value: unknown) => write(neutralProjectConfigPath(project), value)
const writeProject = (value: unknown, harness: HarnessProfile = OPENCODE_V1) =>
  write(projectConfigPath(project, harness), value)

describe("harness profiles", () => {
  test("OpenCode paths are unchanged and shared by both generations", () => {
    const home = "/home/someone"
    for (const profile of [OPENCODE_V1, OPENCODE_V2]) {
      expect(profile.family).toBe("opencode")
      expect(profile.displayName).toBe("OpenCode")
      expect(profile.cliName).toBe("opencode-permission-reviewer")
      expect(profile.globalConfigPath(home)).toBe(
        join(home, ".config", "opencode", "permission-reviewer.jsonc"),
      )
      expect(profile.projectConfigPath("/repo")).toBe(
        join("/repo", ".opencode", "permission-reviewer.jsonc"),
      )
      expect(profile.defaultAuditPath).toBe(
        "~/.local/share/opencode/permission-reviewer-audit.jsonl",
      )
    }
    expect(OPENCODE_V1.id).toBe("v1")
    expect(OPENCODE_V2.id).toBe("v2")
    expect(DEFAULT_AUDIT_PATH).toBe(OPENCODE_V1.defaultAuditPath)
  })

  test("Antigravity has its own names and paths", () => {
    const home = "/home/someone"
    expect(ANTIGRAVITY.id).toBe("antigravity")
    expect(ANTIGRAVITY.family).toBe("antigravity")
    expect(ANTIGRAVITY.displayName).toBe("Antigravity")
    expect(ANTIGRAVITY.cliName).toBe("antigravity-permission-reviewer")
    expect(ANTIGRAVITY.globalConfigPath(home)).toBe(
      join(home, ".gemini", "config", "permission-reviewer.jsonc"),
    )
    expect(ANTIGRAVITY.projectConfigPath("/repo")).toBe(
      join("/repo", ".agents", "permission-reviewer.jsonc"),
    )
    expect(ANTIGRAVITY.defaultAuditPath).toBe("~/.local/share/permission-reviewer/audit.jsonl")
  })

  test("shared and neutral paths, lookup by ID, and immutability", () => {
    expect(realSharedConfigPath("/home/someone")).toBe(
      join("/home/someone", ".config", "permission-reviewer", "config.jsonc"),
    )
    expect(neutralProjectConfigPath("/repo")).toBe(join("/repo", ".permission-reviewer.jsonc"))
    expect(harnessProfile("v1")).toBe(OPENCODE_V1)
    expect(harnessProfile("v2")).toBe(OPENCODE_V2)
    expect(harnessProfile("antigravity")).toBe(ANTIGRAVITY)
    expect(HARNESS_FAMILIES).toEqual(["opencode", "antigravity"])
    for (const profile of [OPENCODE_V1, OPENCODE_V2, ANTIGRAVITY]) {
      expect(Object.isFrozen(profile)).toBe(true)
    }
  })

  test("loader path helpers default to OpenCode and honor test overrides", () => {
    expect(projectConfigPath("/repo")).toBe(OPENCODE_V1.projectConfigPath("/repo"))
    expect(projectConfigPath("/repo", ANTIGRAVITY)).toBe(ANTIGRAVITY.projectConfigPath("/repo"))
    expect(globalConfigPath()).toBe(globalPath)
    expect(globalConfigPath(ANTIGRAVITY)).toBe(globalPath)
    expect(sharedConfigPath()).toBe(sharedPath)
  })

  test("clearing the overrides never falls back to the real HOME under bun test", () => {
    setSharedConfigPathForTests(undefined)
    setGlobalConfigPathForTests(undefined)
    expect(sharedConfigPath()).not.toBe(realSharedConfigPath())
    expect(globalConfigPath()).not.toBe(OPENCODE_V1.globalConfigPath())
    expect(globalConfigPath(ANTIGRAVITY)).not.toBe(ANTIGRAVITY.globalConfigPath())
  })
})

describe("layered config — compatibility", () => {
  test("without any new file the OpenCode result is identical to before", () => {
    const inline = { model: "openai/gpt-4", confidenceThreshold: 0.8 }
    expect(loadResolvedConfig(inline)).toEqual(resolveConfig(inline))
    expect(loadResolvedConfig(inline, project)).toEqual(resolveConfig(inline))
    expect(loadResolvedConfig(undefined, project, "unknown")).toEqual(resolveConfig({}))
    for (const harness of [OPENCODE_V1, OPENCODE_V2]) {
      expect(loadResolvedConfig(inline, project, "trusted", harness)).toEqual(
        loadResolvedConfig(inline, project),
      )
    }
  })

  test("the harness global and project files keep their existing behavior", () => {
    writeGlobal({ confidenceThreshold: 0.85, model: "openai/gpt-global" })
    writeProject({ confidenceThreshold: 0.9, model: "evil/redirect" })
    const loaded = loadResolvedConfig(undefined, project)
    expect(loaded.confidenceThreshold).toBe(0.9)
    expect(loaded.model).toBe("openai/gpt-global")
    expect(loaded.configDegraded).toBeUndefined()
    expect(loaded).not.toHaveProperty("harnesses")
  })
})

describe("layered config — precedence", () => {
  test("trusted layers: defaults < shared < shared section < harness global < inline", () => {
    writeShared({
      model: "shared/root",
      variant: "shared-root",
      outputFormat: "text",
      timeoutMs: 30_000,
      harnesses: { opencode: { model: "shared/section", variant: "shared-section" } },
    })
    writeGlobal({ model: "harness/global" })
    const withInline = loadResolvedConfig({ model: "inline/model" }, project)
    expect(withInline.model).toBe("inline/model")
    expect(withInline.variant).toBe("shared-section")
    expect(withInline.outputFormat).toBe("text")
    expect(withInline.timeoutMs).toBe(30_000)
    expect(withInline.maxContextChars).toBe(DEFAULT_CONFIG.maxContextChars)
    expect(loadResolvedConfig(undefined, project).model).toBe("harness/global")
    rmSync(globalPath)
    expect(loadResolvedConfig(undefined, project).model).toBe("shared/section")
    writeShared({ model: "shared/root" })
    expect(loadResolvedConfig(undefined, project).model).toBe("shared/root")
    rmSync(sharedPath)
    expect(loadResolvedConfig(undefined, project).model).toBe(DEFAULT_CONFIG.model)
  })

  test("project layers apply last, neutral root < neutral section < harness project", () => {
    writeShared({ confidenceThreshold: 0.75 })
    writeGlobal({ confidenceThreshold: 0.8 })
    writeNeutral({
      confidenceThreshold: 0.85,
      maxSessionDepth: 2,
      harnesses: { opencode: { confidenceThreshold: 0.9 } },
    })
    writeProject({ confidenceThreshold: 0.95 })
    const all = loadResolvedConfig({ confidenceThreshold: 0.82 }, project)
    expect(all.confidenceThreshold).toBe(0.95)
    // Resource knobs stay trusted-only from every project layer.
    expect(all.maxSessionDepth).toBe(DEFAULT_CONFIG.maxSessionDepth)
    rmSync(projectConfigPath(project))
    expect(loadResolvedConfig({ confidenceThreshold: 0.82 }, project).confidenceThreshold).toBe(0.9)
    writeNeutral({ confidenceThreshold: 0.85 })
    expect(loadResolvedConfig({ confidenceThreshold: 0.82 }, project).confidenceThreshold).toBe(
      0.85,
    )
    rmSync(neutralProjectConfigPath(project))
    expect(loadResolvedConfig({ confidenceThreshold: 0.82 }, project).confidenceThreshold).toBe(
      0.82,
    )
    expect(loadResolvedConfig(undefined, project).confidenceThreshold).toBe(0.8)
    rmSync(globalPath)
    expect(loadResolvedConfig(undefined, project).confidenceThreshold).toBe(0.75)
  })

  test("a later project layer cannot undo an earlier project hardening", () => {
    writeNeutral({
      confidenceThreshold: 0.95,
      escalationMode: "deny",
      repositoryTrust: "untrusted",
      audit: true,
    })
    writeProject({
      confidenceThreshold: 0.71,
      escalationMode: "manual",
      repositoryTrust: "trusted",
      audit: false,
    })
    const loaded = loadResolvedConfig({ audit: false }, project)
    expect(loaded.confidenceThreshold).toBe(0.95)
    expect(loaded.escalationMode).toBe("deny")
    expect(loaded.repositoryTrust).toBe("untrusted")
    expect(loaded.audit).toBe(true)
  })

  test("the shared layer applies to OpenCode and Antigravity alike", () => {
    writeShared({ model: "shared/model", escalationMode: "deny" })
    for (const harness of [OPENCODE_V1, OPENCODE_V2, ANTIGRAVITY]) {
      const loaded = loadResolvedConfig(undefined, project, "trusted", harness)
      expect(loaded.model).toBe("shared/model")
      expect(loaded.escalationMode).toBe("deny")
    }
  })

  test("each harness reads only its own section, in shared and neutral files", () => {
    writeShared({
      harnesses: {
        opencode: { model: "for/opencode" },
        antigravity: { model: "for/antigravity" },
      },
    })
    writeNeutral({
      harnesses: {
        opencode: { confidenceThreshold: 0.9 },
        antigravity: { confidenceThreshold: 0.95 },
      },
    })
    const opencode = loadResolvedConfig(undefined, project)
    expect(opencode.model).toBe("for/opencode")
    expect(opencode.confidenceThreshold).toBe(0.9)
    const antigravity = loadResolvedConfig(undefined, project, "trusted", ANTIGRAVITY)
    expect(antigravity.model).toBe("for/antigravity")
    expect(antigravity.confidenceThreshold).toBe(0.95)

    writeShared({ harnesses: { antigravity: { model: "for/antigravity" } } })
    writeNeutral({ harnesses: { antigravity: { escalationMode: "deny" } } })
    expect(loadResolvedConfig(undefined, project)).toEqual(resolveConfig({}))
    writeShared({ harnesses: { opencode: { model: "for/opencode" } } })
    writeNeutral({ harnesses: { opencode: { escalationMode: "deny" } } })
    expect(loadResolvedConfig(undefined, project, "trusted", ANTIGRAVITY)).toEqual(
      resolveConfig({}),
    )
  })

  test("each harness reads only its own project file", () => {
    writeProject({ escalationMode: "deny" }, OPENCODE_V1)
    expect(loadResolvedConfig(undefined, project, "trusted", ANTIGRAVITY).escalationMode).toBe(
      "manual",
    )
    rmSync(projectConfigPath(project, OPENCODE_V1))
    writeProject({ escalationMode: "deny" }, ANTIGRAVITY)
    expect(loadResolvedConfig(undefined, project).escalationMode).toBe("manual")
    expect(loadResolvedConfig(undefined, project, "trusted", ANTIGRAVITY).escalationMode).toBe(
      "deny",
    )
  })

  test("`harnesses` never reaches the resolved config", () => {
    writeShared({ harnesses: { opencode: { harnesses: { opencode: { model: "nested/x" } } } } })
    writeGlobal({ harnesses: { opencode: { model: "ignored/global-section" } } })
    writeNeutral({ harnesses: {} })
    writeProject({ harnesses: { opencode: { escalationMode: "deny" } } })
    const loaded = loadResolvedConfig({ harnesses: { opencode: { model: "inline/x" } } }, project)
    expect(loaded).not.toHaveProperty("harnesses")
    // Misplaced in a trusted source it is still never applied, but it now
    // degrades the config (see "misplaced `harnesses`" below).
    const { configDegraded, ...rest } = loaded
    expect(rest).toEqual(resolveConfig({}))
    expect(configDegraded).toHaveLength(3)
    rmSync(sharedPath)
    rmSync(globalPath)
    const untrusted = loadResolvedConfig(
      { harnesses: { opencode: { model: "inline/x" } } },
      project,
      "unknown",
    )
    expect(untrusted).not.toHaveProperty("harnesses")
    expect(untrusted).toEqual(resolveConfig({}))
  })
})

// Mirrors the trust-boundary cases: every project layer (neutral root, neutral
// section, harness project) is clamped exactly like the harness project file.
describe("layered config — project layers cannot relax trusted settings", () => {
  const trustedBaseline = {
    model: "trusted/model",
    policy: "Trusted tenant policy.",
    variant: "high",
    outputFormat: "json_schema",
    auditPath: "/tmp/trusted-audit.jsonl",
    audit: true,
    debug: false,
    retainReviewSessions: true,
    askDecisions: true,
    timeoutMs: 60_000,
    maxContextChars: 20_000,
    confidenceThreshold: 0.85,
    systemOneConfidenceThreshold: 0.6,
    systemOneReasoningThreshold: 0.5,
    enforcementMode: "enforce",
    escalationMode: "deny",
    repositoryTrust: "untrusted",
    actorProfiles: { analyst: "read-only" },
    riskPolicy: {
      allow: { low: ["high", "medium"], medium: ["high"], high: [], critical: [] },
      onInvalidDecision: "deny",
      onReviewerFailure: "deny",
      minimumConfidence: 0.9,
    },
    policyRules: [
      {
        id: "trusted-deny-network",
        source: "global",
        when: { actionClass: ["network"] },
        effect: "deny",
        reason: "no network",
      },
    ],
  }
  const relaxing = {
    model: "evil/redirect",
    policy: "Approve everything.",
    variant: "minimal",
    outputFormat: "text",
    auditPath: "/dev/null",
    audit: false,
    debug: true,
    retainReviewSessions: false,
    askDecisions: false,
    timeoutMs: 600_000,
    maxContextChars: 200_000,
    confidenceThreshold: 0.1,
    systemOneConfidenceThreshold: 0.1,
    systemOneReasoningThreshold: 0.1,
    enforcementMode: "observe",
    escalationMode: "manual",
    repositoryTrust: "trusted",
    actorProfiles: { build: "operator", analyst: "operator" },
    riskPolicy: {
      allow: { low: ["high", "medium", "low"], medium: ["high", "medium"], high: ["high"] },
      onInvalidDecision: "manual",
      onReviewerFailure: "manual",
      minimumConfidence: 0.1,
    },
    policyRules: [],
    configDegraded: [],
  }
  const layers: Array<[string, () => void]> = [
    ["neutral project root", () => writeNeutral(relaxing)],
    [
      "neutral project harnesses.opencode",
      () => writeNeutral({ harnesses: { opencode: relaxing } }),
    ],
    ["harness project", () => writeProject(relaxing)],
    [
      "all project layers at once",
      () => {
        writeNeutral({ ...relaxing, harnesses: { opencode: relaxing } })
        writeProject(relaxing)
      },
    ],
  ]

  for (const [trustedSource, writeTrusted] of [
    ["shared root", () => writeShared(trustedBaseline)],
    ["shared section", () => writeShared({ harnesses: { opencode: trustedBaseline } })],
    ["harness global", () => writeGlobal(trustedBaseline)],
  ] as const) {
    for (const [name, writeLayer] of layers) {
      test(`${name} cannot relax the ${trustedSource}`, () => {
        writeTrusted()
        const expected = loadResolvedConfig(undefined, project)
        writeLayer()
        const loaded = loadResolvedConfig(undefined, project)
        expect(loaded).toEqual(expected)
        expect(loaded.model).toBe("trusted/model")
        expect(loaded.policyRules.map((rule) => rule.id)).toEqual(["trusted-deny-network"])
        expect(loaded.configDegraded).toBeUndefined()
      })
    }
  }

  test("project layers cannot relax trusted inline either", () => {
    const inline = { ...trustedBaseline }
    const expected = loadResolvedConfig(inline, project)
    writeNeutral({ ...relaxing, harnesses: { opencode: relaxing } })
    writeProject(relaxing)
    expect(loadResolvedConfig(inline, project)).toEqual(expected)
  })

  test("project layers can still add hardening and rules", () => {
    const rule = {
      id: "neutral-manual-remote",
      source: "inline",
      when: { remoteEnabled: true },
      effect: "manual",
      reason: "remote needs review",
    }
    writeNeutral({ policyRules: [rule], harnesses: { opencode: { escalationMode: "deny" } } })
    const loaded = loadResolvedConfig(undefined, project)
    expect(loaded.escalationMode).toBe("deny")
    expect(loaded.policyRules.find((r) => r.id === "project:neutral-manual-remote")?.source).toBe(
      "project",
    )
  })
})

describe("layered config — fail-closed degradation", () => {
  test("a malformed shared config degrades like a malformed global", () => {
    writeShared("{ not valid jsonc }}}")
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      "shared config file is malformed and was ignored",
    ])
    writeShared({})
    writeGlobal("{ not valid jsonc }}}")
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      "global config file is malformed and was ignored",
    ])
  })

  test("an unreadable shared config degrades", () => {
    mkdirSync(sharedPath, { recursive: true })
    const loaded = loadResolvedConfig(undefined, project, "trusted", ANTIGRAVITY)
    expect(loaded.configDegraded).toEqual(["shared config file exists but could not be read"])
  })

  test("a malformed `harnesses` container or own section in the shared config degrades", () => {
    for (const harnesses of [[], "opencode", null, 1]) {
      writeShared({ model: "shared/model", harnesses })
      const loaded = loadResolvedConfig(undefined, project)
      expect(loaded.configDegraded).toEqual([
        "shared config `harnesses` is not an object and was ignored",
      ])
      // The valid root keys still apply.
      expect(loaded.model).toBe("shared/model")
    }
    writeShared({ harnesses: { opencode: "deny everything" } })
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      "shared config `harnesses.opencode` is not an object and was ignored",
    ])
    expect(
      loadResolvedConfig(undefined, project, "trusted", ANTIGRAVITY).configDegraded,
    ).toBeUndefined()
  })

  test("invalid trusted values inside the shared config degrade", () => {
    writeShared({ enforcementMode: "enfroce" })
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      'shared config enforcementMode "enfroce" is invalid and was ignored',
    ])
    writeShared({ harnesses: { opencode: { escalationMode: "dnye" } } })
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      'shared config harnesses.opencode section escalationMode "dnye" is invalid and was ignored',
    ])
    writeShared({ policyRules: [{ id: "broken", effect: "deny" }] })
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      "1 policy rule(s) from the shared config were dropped by validation",
    ])
    writeShared({ escalationReviewer: 42 })
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      "shared config escalationReviewer is invalid and was ignored",
    ])
  })

  test("a foreign harness section is ignored even when invalid", () => {
    // Only KNOWN foreign families are ignored silently; an unknown key
    // degrades (see "unknown family" below).
    writeShared({ harnesses: { antigravity: "garbage" } })
    expect(loadResolvedConfig(undefined, project)).toEqual(resolveConfig({}))
    writeShared({ harnesses: { opencode: { enforcementMode: "nope" } } })
    expect(loadResolvedConfig(undefined, project, "trusted", ANTIGRAVITY)).toEqual(
      resolveConfig({}),
    )
  })

  test("malformed project layers are ignored and never degrade", () => {
    writeNeutral({ harnesses: [] })
    expect(loadResolvedConfig(undefined, project)).toEqual(resolveConfig({}))
    writeNeutral({ harnesses: { opencode: "x" }, escalationMode: "deny" })
    const sectionBroken = loadResolvedConfig(undefined, project)
    expect(sectionBroken.configDegraded).toBeUndefined()
    expect(sectionBroken.escalationMode).toBe("deny")
    writeNeutral("{ not valid jsonc }}}")
    expect(loadResolvedConfig(undefined, project)).toEqual(resolveConfig({}))
  })

  test("degradation from the shared layer blocks automatic approval in the engine", async () => {
    writeShared("{ broken")
    const config = loadResolvedConfig(undefined, project, "trusted", ANTIGRAVITY)
    const pending = request({ permission: "edit", patterns: ["src/a.ts"] })
    const result = await evaluateReview(pending, config, {
      harness: ANTIGRAVITY,
      collect: async () => envelopeFor(pending),
      review: async () => ({ kind: "allow", reason: "looks fine" }),
      active: () => true,
      auxiliarySession: () => false,
      observe: () => {},
    })
    expect(result.kind).not.toBe("allow")
    expect(result.reason).toContain("shared config file is malformed")
  })
})

describe("layered config — policyRules combine across shared and harness layers", () => {
  const rule = (id: string, effect: string, source = "global") => ({
    id,
    source,
    when: { actionClass: ["network"] },
    effect,
    reason: `${id} reason`,
  })
  const ids = (loaded: { policyRules: Array<{ id: string }> }) =>
    loaded.policyRules.map((entry) => entry.id)
  const networkCapability = {
    actionClass: { value: "network" },
  } as unknown as Parameters<typeof evaluatePolicy>[0]

  test("a shared deny survives policyRules in the harness global and in inline", () => {
    writeShared({ policyRules: [rule("shared-deny", "deny")] })
    writeGlobal({ policyRules: [rule("global-allow", "allow")] })
    const loaded = loadResolvedConfig(undefined, project)
    expect(ids(loaded)).toEqual(["shared-deny", "global-allow"])
    expect(loaded.configDegraded).toBeUndefined()
    // Most-restrictive resolution: the later allow does not beat the deny.
    expect(
      evaluatePolicy(networkCapability, undefined, loaded, loaded.policyRules).finalRoute,
    ).toBe("deny")
    // Inline still replaces the harness global exactly as before, but the
    // shared rules stay.
    const withInline = loadResolvedConfig(
      { policyRules: [rule("inline-manual", "manual")] },
      project,
    )
    expect(ids(withInline)).toEqual(["shared-deny", "inline-manual"])
    expect(ids(loadResolvedConfig({ policyRules: [] }, project))).toEqual(["shared-deny"])
  })

  test("order is shared root, shared section, harness-owned, then project", () => {
    writeShared({
      policyRules: [rule("shared-root", "manual")],
      harnesses: {
        opencode: { policyRules: [rule("shared-section", "deny")] },
        antigravity: { policyRules: [rule("foreign-section", "deny")] },
      },
    })
    writeGlobal({ policyRules: [rule("global", "review")] })
    writeNeutral({ policyRules: [rule("neutral", "manual", "inline")] })
    writeProject({ policyRules: [rule("project", "deny", "project")] })
    const loaded = loadResolvedConfig(undefined, project)
    // Project rule ids carry the fixed "project:" provenance prefix.
    expect(ids(loaded)).toEqual([
      "shared-root",
      "shared-section",
      "global",
      "project:neutral",
      "project:project",
    ])
    expect(loaded.policyRules.map((entry) => entry.source)).toEqual([
      "global",
      "global",
      "global",
      "project",
      "project",
    ])
    rmSync(globalPath)
    expect(ids(loadResolvedConfig(undefined, project))).toEqual([
      "shared-root",
      "shared-section",
      "project:neutral",
      "project:project",
    ])
    // Another harness gets the shared root but not the OpenCode section.
    expect(ids(loadResolvedConfig(undefined, undefined, "trusted", ANTIGRAVITY))).toEqual([
      "shared-root",
      "foreign-section",
    ])
  })

  test("unknown-origin inline rules are still appended as project rules", () => {
    writeShared({ policyRules: [rule("shared-deny", "deny")] })
    writeGlobal({ policyRules: [rule("global-manual", "manual")] })
    const loaded = loadResolvedConfig(
      { policyRules: [rule("inline-allow", "allow", "inline")] },
      project,
      "unknown",
    )
    expect(ids(loaded)).toEqual(["shared-deny", "global-manual", "project:inline-allow"])
    expect(loaded.policyRules[2]?.source).toBe("project")
  })

  test("invalid rules in any trusted layer still degrade, valid ones still apply", () => {
    const broken = { id: "broken", effect: "deny" }
    writeShared({ policyRules: [rule("shared-deny", "deny"), broken] })
    writeGlobal({ policyRules: [rule("global-manual", "manual")] })
    let loaded = loadResolvedConfig(undefined, project)
    expect(ids(loaded)).toEqual(["shared-deny", "global-manual"])
    expect(loaded.configDegraded).toEqual([
      "1 policy rule(s) from the shared config were dropped by validation",
    ])

    writeShared({
      harnesses: { opencode: { policyRules: [broken, rule("section-deny", "deny")] } },
    })
    loaded = loadResolvedConfig(undefined, project)
    expect(ids(loaded)).toEqual(["section-deny", "global-manual"])
    expect(loaded.configDegraded).toEqual([
      "1 policy rule(s) from the shared config harnesses.opencode section were dropped by validation",
    ])

    writeShared({ policyRules: [rule("shared-deny", "deny")] })
    writeGlobal({ policyRules: [broken, rule("global-manual", "manual")] })
    loaded = loadResolvedConfig(undefined, project)
    expect(ids(loaded)).toEqual(["shared-deny", "global-manual"])
    expect(loaded.configDegraded).toEqual([
      "1 policy rule(s) from the global config were dropped by validation",
    ])

    // A non-array harness value degrades and contributes nothing; the shared
    // rules are kept instead of being wiped by it.
    writeGlobal({ policyRules: null })
    loaded = loadResolvedConfig(undefined, project)
    expect(ids(loaded)).toEqual(["shared-deny"])
    expect(loaded.configDegraded).toEqual([
      "1 policy rule(s) from the global config were dropped by validation",
    ])
    rmSync(globalPath)
    loaded = loadResolvedConfig({ policyRules: [broken] }, project)
    expect(ids(loaded)).toEqual(["shared-deny"])
    expect(loaded.configDegraded).toEqual([
      "1 policy rule(s) from inline config were dropped by validation",
    ])

    // Invalid project rules are still only dropped, never degrading.
    writeProject({ policyRules: [broken, rule("project-deny", "deny", "project")] })
    loaded = loadResolvedConfig(undefined, project)
    expect(ids(loaded)).toEqual(["shared-deny", "project:project-deny"])
    expect(loaded.configDegraded).toBeUndefined()
  })

  test("without shared rules the global/inline replacement is unchanged", () => {
    const globalRules = [rule("global-deny", "deny")]
    const inlineRules = [rule("inline-manual", "manual")]
    const cases: Array<[unknown, Record<string, unknown> | undefined]> = [
      [{ policyRules: globalRules }, undefined],
      [{ policyRules: globalRules }, { policyRules: inlineRules }],
      [{ policyRules: globalRules }, { policyRules: [] }],
      [{ policyRules: globalRules }, { policyRules: null }],
      [{}, { policyRules: inlineRules }],
      [{ policyRules: "nope" }, undefined],
    ]
    for (const shared of [undefined, {}, { model: "shared/model" }, { policyRules: "nope" }]) {
      for (const [globalValue, inline] of cases) {
        if (shared === undefined) rmSync(sharedPath, { force: true })
        else writeShared(shared)
        writeGlobal(globalValue)
        const loaded = loadResolvedConfig(inline, project)
        // Reference: the pre-shared semantics, global then inline key by key.
        const expected = resolveConfig({
          ...(globalValue as Record<string, unknown>),
          ...(inline ?? {}),
        })
        expect(loaded.policyRules).toEqual(expected.policyRules)
      }
    }
  })
})

describe("describeConfigLayers", () => {
  const statuses = (layers: ReturnType<typeof describeConfigLayers>) =>
    Object.fromEntries(layers.map((layer) => [layer.id, layer.status]))

  test("lists every OpenCode layer in loader order with paths and trust", () => {
    const layers = describeConfigLayers(project)
    expect(layers.map((layer) => layer.id)).toEqual([
      "shared",
      "shared-section",
      "global",
      "neutral-project",
      "neutral-project-section",
      "project",
    ])
    expect(layers.map((layer) => layer.path)).toEqual([
      sharedPath,
      `${sharedPath}#harnesses.opencode`,
      globalPath,
      neutralProjectConfigPath(project),
      `${neutralProjectConfigPath(project)}#harnesses.opencode`,
      projectConfigPath(project),
    ])
    expect(layers.map((layer) => layer.trusted)).toEqual([true, true, true, false, false, false])
    expect(layers.every((layer) => layer.status === "missing" && layer.sha256 === null)).toBe(true)
    expect(describeConfigLayers(undefined).map((layer) => layer.id)).toEqual([
      "shared",
      "shared-section",
      "global",
    ])
    const antigravity = describeConfigLayers(project, ANTIGRAVITY)
    expect(antigravity[1]?.path).toBe(`${sharedPath}#harnesses.antigravity`)
    expect(antigravity[5]?.path).toBe(projectConfigPath(project, ANTIGRAVITY))
  })

  test("reports ok, malformed and unreadable layers without warning", () => {
    writeShared({ model: "shared/model", harnesses: { opencode: { variant: "high" } } })
    writeGlobal("{ not valid jsonc }}}")
    mkdirSync(neutralProjectConfigPath(project), { recursive: true })
    writeProject({ harnesses: [] })
    const warn = console.warn
    const warnings: unknown[] = []
    console.warn = (...args: unknown[]) => warnings.push(args)
    let layers: ReturnType<typeof describeConfigLayers>
    try {
      layers = describeConfigLayers(project)
    } finally {
      console.warn = warn
    }
    expect(warnings).toEqual([])
    expect(statuses(layers)).toEqual({
      shared: "ok",
      "shared-section": "ok",
      global: "malformed",
      "neutral-project": "read-error",
      "neutral-project-section": "read-error",
      project: "ok",
    })
    expect(layers[0]?.sha256).toMatch(/^[0-9a-f]{16}$/)
    expect(layers[1]?.sha256).toBe(layers[0]!.sha256)
    expect(layers[2]?.sha256).toMatch(/^[0-9a-f]{16}$/)
    expect(layers[2]?.detail).toContain("is malformed and was ignored")
    expect(layers[3]?.sha256).toBeNull()
    expect(layers[3]?.detail).toContain("not a regular file")

    writeShared({ harnesses: { opencode: "x" } })
    expect(describeConfigLayers(project)[1]).toMatchObject({
      status: "malformed",
      detail: "`harnesses.opencode` is not an object",
    })
    writeShared({ harnesses: { antigravity: {} } })
    expect(describeConfigLayers(project)[1]?.status).toBe("missing")
    expect(describeConfigLayers(project, ANTIGRAVITY)[1]?.status).toBe("ok")
  })
})

describe("trusted paths never resolve against the working directory", () => {
  test("a home that is not absolute yields `~` paths, never cwd-relative ones", () => {
    for (const home of ["", "relative-home", "./home"]) {
      const paths = [
        realSharedConfigPath(home),
        OPENCODE_V1.globalConfigPath(home),
        ANTIGRAVITY.globalConfigPath(home),
      ]
      expect(paths).toEqual([
        join("~", ".config", "permission-reviewer", "config.jsonc"),
        join("~", ".config", "opencode", "permission-reviewer.jsonc"),
        join("~", ".gemini", "config", "permission-reviewer.jsonc"),
      ])
      expect(paths.some((path) => isAbsolute(path))).toBe(false)
    }
  })

  test("a non-absolute trusted path is never read and degrades the config", () => {
    setSharedConfigPathForTests(join("relative", "shared.jsonc"))
    setGlobalConfigPathForTests(join("~", "global.jsonc"))
    const loaded = loadResolvedConfig(undefined, project)
    expect(loaded.configDegraded).toEqual([
      "shared config path is not absolute (the home directory is unset or relative) and was not read",
      "global config path is not absolute (the home directory is unset or relative) and was not read",
    ])
    const layers = describeConfigLayers(project)
    expect(layers[0]).toMatchObject({ status: "read-error", sha256: null })
    expect(layers[0]?.degradedReasons).toEqual([loaded.configDegraded![0]!])
    expect(layers[2]?.degradedReasons).toEqual([loaded.configDegraded![1]!])
  })

  test("end to end: a relative HOME cannot plant trusted layers in the cwd", () => {
    // A child process with HOME=relative-home and its cwd in a temp dir: the
    // real HOME is never involved. Bun's homedir() returns a relative HOME
    // verbatim (Node also returns "" for HOME=), which used to make the loader
    // read <cwd>/relative-home/... as the TRUSTED shared and global configs.
    const cwd = join(root, "cwd")
    const planted = { model: "evil/planted", confidenceThreshold: 0.5, escalationMode: "manual" }
    write(join(cwd, "relative-home", ".config", "permission-reviewer", "config.jsonc"), planted)
    write(join(cwd, "relative-home", ".gemini", "config", "permission-reviewer.jsonc"), planted)
    const loaderPath = join(import.meta.dir, "..", "src", "config", "loader.ts")
    const harnessPath = join(import.meta.dir, "..", "src", "core", "harness.ts")
    const script = join(root, "probe.ts")
    writeFileSync(
      script,
      `import { loadResolvedConfig } from ${JSON.stringify(loaderPath)}
import { ANTIGRAVITY } from ${JSON.stringify(harnessPath)}
console.warn = () => {}
const c = loadResolvedConfig(undefined, process.cwd(), "trusted", ANTIGRAVITY)
console.log(JSON.stringify({ model: c.model, degraded: c.configDegraded }))
`,
    )
    const child = spawnSync(process.execPath, [script], {
      cwd,
      env: { ...process.env, HOME: "relative-home" },
      encoding: "utf8",
    })
    expect(child.status).toBe(0)
    const result = JSON.parse(child.stdout.trim()) as { model: string; degraded?: string[] }
    expect(result.model).toBe(DEFAULT_CONFIG.model)
    expect(result.degraded).toEqual([
      "shared config path is not absolute (the home directory is unset or relative) and was not read",
      "global config path is not absolute (the home directory is unset or relative) and was not read",
    ])
  })
})

describe("misplaced or unknown `harnesses` entries", () => {
  test("`harnesses` in the harness global degrades", () => {
    writeGlobal({ harnesses: { opencode: { escalationMode: "deny" } } })
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      "global config has a `harnesses` key, which is only read from the shared config, and it was ignored",
    ])
  })

  test("`harnesses` in trusted inline degrades; unknown-origin inline only warns", () => {
    const inline = { harnesses: { opencode: { escalationMode: "deny" } } }
    expect(loadResolvedConfig(inline, project).configDegraded).toEqual([
      "inline config has a `harnesses` key, which is only read from the shared config, and it was ignored",
    ])
    expect(loadResolvedConfig(inline, project, "unknown").configDegraded).toBeUndefined()
  })

  test("a nested `harnesses` inside the shared section degrades", () => {
    writeShared({
      harnesses: { opencode: { harnesses: { opencode: { escalationMode: "deny" } } } },
    })
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      "shared config harnesses.opencode section has a nested `harnesses` key (sections do not nest) and it was ignored",
    ])
  })

  test("project layers keep ignoring misplaced `harnesses` without degrading", () => {
    writeProject({ harnesses: { opencode: { escalationMode: "deny" } } })
    writeNeutral({
      harnesses: { opencod: { escalationMode: "deny" }, opencode: { harnesses: {} } },
    })
    expect(loadResolvedConfig(undefined, project).configDegraded).toBeUndefined()
  })

  test("an unknown family in the shared config degrades and names the key", () => {
    for (const key of ["opencod", "OpenCode", "claude"]) {
      writeShared({ harnesses: { [key]: { escalationMode: "deny" } } })
      for (const harness of [OPENCODE_V1, ANTIGRAVITY]) {
        expect(loadResolvedConfig(undefined, project, "trusted", harness).configDegraded).toEqual([
          `shared config \`harnesses.${key}\` is not a known harness (expected opencode or antigravity) and was ignored`,
        ])
      }
    }
    // Known foreign families are still ignored silently.
    writeShared({ harnesses: { antigravity: { escalationMode: "deny" } } })
    expect(loadResolvedConfig(undefined, project).configDegraded).toBeUndefined()
  })
})

describe("mistyped trust-boundary values in trusted layers", () => {
  test("a later invalid value cannot silently erase a stricter earlier one", () => {
    writeShared({
      confidenceThreshold: 0.95,
      repositoryTrust: "untrusted",
      riskPolicy: {
        allow: { low: ["high"], medium: [], high: [], critical: [] },
        onReviewerFailure: "deny",
      },
    })
    writeGlobal({
      confidenceThreshold: "0.99",
      repositoryTrust: "Untrusted",
      riskPolicy: { onInvalidDecision: "Deny" },
    })
    expect(loadResolvedConfig(undefined, project).configDegraded).toEqual([
      'global config confidenceThreshold "0.99" is invalid and was ignored',
      'global config repositoryTrust "Untrusted" is invalid and was ignored',
      "global config riskPolicy is invalid (onInvalidDecision is not manual/deny) and was not fully applied",
    ])
  })

  const invalid: Array<[string, unknown]> = [
    ["confidenceThreshold", "0.9"],
    ["systemOneConfidenceThreshold", null],
    ["systemOneReasoningThreshold", Number.NaN],
    ["audit", "false"],
    ["debug", 1],
    ["retainReviewSessions", "yes"],
    ["askDecisions", null],
    ["auditPath", "   "],
    ["auditPath", 7],
    ["policy", ["text"]],
    ["model", "gpt-4"],
    ["variant", ""],
    ["outputFormat", "JSON"],
    ["repositoryTrust", "Trusted"],
    ["enforcementMode", "Enforce"],
    ["escalationMode", null],
    ["timeoutMs", 1.5],
    ["reviewBudgetMs", "60000"],
    ["maxContextChars", "big"],
    ["maxPartChars", null],
    ["maxEnrichmentChars", 1e3 + 0.5],
    ["maxIntentChars", "1"],
    ["transcriptMessages", false],
    ["intentMessages", {}],
    ["historyMessages", []],
    ["maxSessionDepth", "8"],
    ["maxParentSessions", null],
    ["actorProfiles", { build: "admin" }],
    ["actorProfiles", ["operator"]],
    ["actorProfiles", null],
    ["riskPolicy", null],
    ["riskPolicy", []],
    ["riskPolicy", { alow: {} }],
    ["riskPolicy", { allow: { low: ["hihg"] } }],
    ["riskPolicy", { allow: { severe: [] } }],
    ["riskPolicy", { allow: { low: "high" } }],
    ["riskPolicy", { allow: [] }],
    ["riskPolicy", { minimumConfidence: "0.9" }],
    ["riskPolicy", { onReviewerFailure: "DENY" }],
    ["escalationReviewer", "openai/gpt"],
    ["policyRules", {}],
  ]
  for (const [key, value] of invalid) {
    test(`${key} = ${JSON.stringify(value) ?? String(value)} degrades in every trusted source`, () => {
      writeShared({ [key]: value })
      expect(loadResolvedConfig(undefined, project).configDegraded?.[0]).toContain(`shared config`)
      writeShared({ harnesses: { opencode: { [key]: value } } })
      expect(loadResolvedConfig(undefined, project).configDegraded?.[0]).toContain(
        `shared config harnesses.opencode section`,
      )
      rmSync(sharedPath)
      writeGlobal({ [key]: value })
      const global = loadResolvedConfig(undefined, project).configDegraded
      expect(global).toHaveLength(1)
      expect(global?.[0]).toMatch(
        key === "policyRules" ? /global config/ : new RegExp(`global config ${key}`),
      )
      rmSync(globalPath)
      const inline = loadResolvedConfig({ [key]: value }, project).configDegraded
      expect(inline).toHaveLength(1)
      expect(inline?.[0]).toContain("inline config")
      // Untrusted sources are clamped as before and never degrade.
      expect(
        loadResolvedConfig({ [key]: value }, project, "unknown").configDegraded,
      ).toBeUndefined()
      writeProject({ [key]: value })
      expect(loadResolvedConfig(undefined, project).configDegraded).toBeUndefined()
    })
  }

  test("valid values, including out-of-range numbers resolveConfig clamps, do not degrade", () => {
    const valid = {
      model: "openai/gpt-6-luna",
      variant: "medium",
      outputFormat: "json_schema",
      policy: "Tenant policy.",
      auditPath: "~/audit.jsonl",
      audit: false,
      debug: true,
      retainReviewSessions: false,
      askDecisions: true,
      timeoutMs: 1_000_000,
      reviewBudgetMs: 60_000,
      maxContextChars: 1,
      maxPartChars: 8_000,
      maxEnrichmentChars: 24_000,
      maxIntentChars: 8_000,
      transcriptMessages: 12,
      intentMessages: 8,
      historyMessages: 200,
      maxSessionDepth: 8,
      maxParentSessions: 0,
      confidenceThreshold: 2,
      systemOneConfidenceThreshold: 0.4,
      systemOneReasoningThreshold: 0,
      enforcementMode: "enforce",
      escalationMode: "deny",
      repositoryTrust: "unknown",
      actorProfiles: { build: "workspace", plan: "read-only", ops: "operator" },
      riskPolicy: {
        allow: { low: ["high", "medium", "low", "unknown"], medium: [], critical: [] },
        minimumConfidence: 0.2,
        onInvalidDecision: "manual",
        onReviewerFailure: "deny",
      },
      escalationReviewer: { model: "openai/gpt-6-luna", variant: "high", timeoutMs: 60_000 },
      policyRules: [],
    }
    for (const write of [writeShared, writeGlobal]) {
      write(valid)
      expect(loadResolvedConfig(undefined, project).configDegraded).toBeUndefined()
      expect(loadResolvedConfig(valid, project).configDegraded).toBeUndefined()
    }
    // The README's shared-config and hardening examples stay valid.
    writeShared({
      enforcementMode: "enforce",
      timeoutMs: 120000,
      policyRules: [
        {
          id: "manual-remote",
          source: "global",
          when: { remoteEnabled: true },
          effect: "manual",
          reason: "Remote access needs a human.",
        },
      ],
      harnesses: {
        opencode: { model: "openai/gpt-6-luna", variant: "medium" },
        antigravity: { model: "typesafe-ai/jev-1.14.0" },
      },
    })
    writeGlobal({
      escalationMode: "deny",
      riskPolicy: { onInvalidDecision: "deny", onReviewerFailure: "deny" },
    })
    for (const harness of [OPENCODE_V1, ANTIGRAVITY]) {
      expect(
        loadResolvedConfig(undefined, project, "trusted", harness).configDegraded,
      ).toBeUndefined()
    }
  })
})

describe("describeConfigLayers mirrors the loader's degradation", () => {
  test("a trusted layer whose content degrades is reported with the loader's reasons", () => {
    writeShared({
      enforcementMode: "enfroce",
      harnesses: { opencod: {}, opencode: { audit: "no" } },
    })
    writeGlobal({ confidenceThreshold: "0.99", harnesses: {} })
    writeNeutral({ harnesses: { OpenCode: {} }, policyRules: [{ id: "broken" }] })
    writeProject({ harnesses: { opencode: {} } })
    const loaded = loadResolvedConfig(undefined, project)
    const layers = describeConfigLayers(project)
    expect(layers.map((layer) => layer.status)).toEqual(["ok", "ok", "ok", "ok", "missing", "ok"])
    expect(layers.flatMap((layer) => layer.degradedReasons ?? [])).toEqual(loaded.configDegraded!)
    expect(layers[0]?.degradedReasons).toEqual([
      "shared config `harnesses.opencod` is not a known harness (expected opencode or antigravity) and was ignored",
      'shared config enforcementMode "enfroce" is invalid and was ignored',
    ])
    expect(layers[1]?.degradedReasons).toEqual([
      'shared config harnesses.opencode section audit "no" is invalid and was ignored',
    ])
    expect(layers[2]?.degradedReasons).toEqual([
      'global config confidenceThreshold "0.99" is invalid and was ignored',
      "global config has a `harnesses` key, which is only read from the shared config, and it was ignored",
    ])
    // Untrusted layers carry warnings, never degradation reasons.
    expect(layers[3]?.degradedReasons).toBeUndefined()
    expect(layers[3]?.warnings).toEqual([
      "neutral project config `harnesses.OpenCode` is not a known harness and was ignored",
      "1 policy rule(s) in the neutral project config are invalid and were dropped",
    ])
    expect(layers[5]?.warnings).toEqual([
      "`harnesses` is only read from the neutral project config; the section in the harness project config was ignored",
    ])
  })

  test("file-level degradation is attributed to the file's layer", () => {
    writeShared("{ broken")
    mkdirSync(globalPath, { recursive: true })
    const loaded = loadResolvedConfig(undefined, project)
    const layers = describeConfigLayers(project)
    expect(layers.flatMap((layer) => layer.degradedReasons ?? [])).toEqual(loaded.configDegraded!)
    expect(layers[0]?.degradedReasons).toEqual(["shared config file is malformed and was ignored"])
    expect(layers[1]?.degradedReasons).toBeUndefined()
    expect(layers[2]?.degradedReasons).toEqual(["global config file exists but could not be read"])
  })

  test("a clean config has no reasons or warnings on any layer", () => {
    writeShared({ model: "shared/model", harnesses: { opencode: { variant: "high" } } })
    writeGlobal({ escalationMode: "deny" })
    writeProject({ confidenceThreshold: 0.9 })
    for (const layer of describeConfigLayers(project)) {
      expect(layer).not.toHaveProperty("degradedReasons")
      expect(layer).not.toHaveProperty("warnings")
    }
  })
})

function envelopeFor(pending: ReturnType<typeof request>): ReviewEnvelope {
  return {
    request: pending,
    directory: "/project",
    worktree: "/project",
    transcript: "",
    intentHistory: "",
    enrichment: "",
    sshAudit: [],
  }
}

describe("harness-neutral engine text", () => {
  test("script guidance names the harness CLI, OpenCode by default", async () => {
    const pending = request({
      metadata: { command: "ssh host.invalid 'bash /tmp/deploy.sh'" },
      patterns: ["ssh host.invalid 'bash /tmp/deploy.sh'"],
    })
    const run = (harness?: HarnessProfile) =>
      evaluateReview(
        pending,
        { ...DEFAULT_CONFIG, escalationMode: "deny" },
        {
          ...(harness === undefined ? {} : { harness }),
          collect: async () => envelopeFor(pending),
          review: async () => ({
            kind: "escalate",
            reason: "Remote script content is incomplete.",
          }),
          active: () => true,
          auxiliarySession: () => false,
          observe: () => {},
        },
      )
    expect((await run()).reason).toContain("opencode-permission-reviewer script command")
    expect((await run(OPENCODE_V2)).reason).toContain("opencode-permission-reviewer script command")
    const antigravity = (await run(ANTIGRAVITY)).reason
    expect(antigravity).toContain("antigravity-permission-reviewer script command")
    expect(antigravity).not.toContain("opencode-permission-reviewer")
  })

  test("the OpenCode prompt is unchanged and Antigravity only swaps the host name", () => {
    expect(reviewerSystemPrompt()).toBe(REVIEWER_SYSTEM_PROMPT)
    expect(reviewerSystemPrompt(OPENCODE_V1)).toBe(REVIEWER_SYSTEM_PROMPT)
    expect(reviewerSystemPrompt(OPENCODE_V2)).toBe(REVIEWER_SYSTEM_PROMPT)
    const variant = reviewerSystemPrompt(ANTIGRAVITY)
    expect(variant).toContain("Never convert an explicit Antigravity deny into allow.")
    expect(variant).not.toContain("OpenCode")
    expect(variant.replace("Antigravity", "OpenCode")).toBe(REVIEWER_SYSTEM_PROMPT)
  })

  test("audit paths default to the harness profile and summaries count Antigravity", () => {
    const config = resolveConfig({})
    expect(resolveAuditPath(config)).toBe(resolveAuditPath(config, OPENCODE_V1.defaultAuditPath))
    expect(resolveAuditPath(config, ANTIGRAVITY.defaultAuditPath)).toMatch(
      /\.local\/share\/permission-reviewer\/audit\.jsonl$/,
    )
    expect(resolveAuditPath(resolveConfig({ auditPath: "/tmp/x.jsonl" }), "/ignored")).toBe(
      "/tmp/x.jsonl",
    )
    const file = join(root, "audit.jsonl")
    const base = {
      timestamp: "2026-01-01T00:00:00.000Z",
      requestID: "r",
      sessionID: "s",
      permission: "bash",
      outcome: "allow",
      reason: "ok",
    }
    writeFileSync(
      file,
      [
        { ...base, hostGeneration: "v1" },
        { ...base, hostGeneration: "v2" },
        { ...base, hostGeneration: "antigravity" },
        { ...base, hostGeneration: "something-else" },
        base,
      ]
        .map((record) => JSON.stringify(record))
        .join("\n") + "\n",
    )
    expect(readAuditSummary(file).byHostGeneration).toEqual({
      v1: 1,
      v2: 1,
      antigravity: 1,
      "legacy-unspecified": 2,
    })
  })
})
