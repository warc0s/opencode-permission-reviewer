/**
 * Behavioral tests for branches of the safety-critical modules that the rest
 * of the suite did not exercise (the coverage gate in scripts/check-coverage.ts
 * requires 100% line coverage on them). Every case drives the public API with
 * an input that reaches the branch and asserts on the observable result.
 */
import { describe, expect, test } from "bun:test"
import { analyzeCapability } from "../src/capability/bash-analyzer.ts"
import { parseCommand } from "../src/capability/command-parser.ts"
import { DEFAULT_CONFIG } from "../src/config.ts"
import { parseDecision, parseDecisionFromText } from "../src/decision.ts"
import { emergencyBrakeReason } from "../src/emergency-brake.ts"
import { evaluatePolicy } from "../src/policy/policy-engine.ts"
import type { PolicyRule } from "../src/types.ts"
import { decision, request } from "./helpers.ts"

const DESTRUCTION = "Emergency brake: command contains unmistakable broad system destruction."

function bash(command: string) {
  return request({ patterns: [command], metadata: { command } })
}

describe("decision: optional script_analysis field", () => {
  test("a valid script_analysis is carried through verbatim", () => {
    const analysis = "The script only lists files under ./dist and prints their sizes."
    const parsed = parseDecision(decision("allow", { script_analysis: analysis }))
    expect(parsed).toBeDefined()
    expect(parsed!.script_analysis).toBe(analysis)
    expect(parsed).toEqual(decision("allow", { script_analysis: analysis }))
  })

  test("an absent script_analysis is not materialized as a key", () => {
    const parsed = parseDecision(decision("allow"))
    expect(parsed).toBeDefined()
    expect(Object.hasOwn(parsed!, "script_analysis")).toBe(false)
  })

  test.each([
    ["exactly 20 characters", "a".repeat(20)],
    ["exactly 1500 characters", "a".repeat(1500)],
  ])("accepts a script_analysis of %s", (_label, analysis) => {
    expect(parseDecision(decision("allow", { script_analysis: analysis }))?.script_analysis).toBe(
      analysis,
    )
  })

  test.each([
    ["a non-string", 42],
    ["null", null],
    ["19 characters", "a".repeat(19)],
    ["1501 characters", "a".repeat(1501)],
  ])("rejects the whole decision when script_analysis is %s", (_label, analysis) => {
    expect(parseDecision({ ...decision("allow"), script_analysis: analysis })).toBeUndefined()
  })

  test("a malformed script_analysis in text mode fails closed instead of dropping the field", () => {
    const text = JSON.stringify({ ...decision("allow"), script_analysis: "too short" })
    expect(parseDecisionFromText(text)).toBeUndefined()
  })
})

describe("emergency brake: structured `>&` redirections", () => {
  test.each([
    "echo x >& /dev/sda",
    "echo x >&/dev/nvme0n1",
    "printf data >& /dev/disk/by-id/ata-SSD",
    "sh -c 'echo x >& /dev/sdb'",
  ])("`>&` onto a block device (stdout+stderr to a file) brakes: %s", (command) => {
    expect(emergencyBrakeReason(bash(command))).toBe(DESTRUCTION)
  })

  test.each([
    // fd duplication, not a file write
    "echo x >&2",
    "echo x >& 2",
    // fd close
    "echo x >&-",
    // a file target that is not a block device
    "echo x >& /dev/null",
    "echo x >& ./build.log",
  ])(
    "`>&` that duplicates/closes an fd or writes a non-device file does not brake: %s",
    (command) => {
      expect(emergencyBrakeReason(bash(command))).toBeUndefined()
    },
  )

  // bash and zsh treat `1>&word` (word not digits or `-`) exactly like
  // `>&word`: the output is written to the FILE `word`. A descriptor prefix
  // therefore must not exempt the redirection from the brake.
  test.each(["echo x 1>& /dev/sda", "echo x 1>&/dev/sda", "echo x 2>& /dev/sda"])(
    "fd-prefixed `>&` onto a block device brakes: %s",
    (command) => {
      expect(emergencyBrakeReason(bash(command))).toBe(DESTRUCTION)
    },
  )
})

describe("policy engine: privilegeEscalation condition", () => {
  const rules: PolicyRule[] = [
    {
      id: "privilege-manual",
      source: "builtin",
      when: { privilegeEscalation: true },
      effect: "manual",
      reason: "Privilege escalation needs a human.",
    },
  ]

  function capabilityOf(command: string) {
    return analyzeCapability(parseCommand(command), "/home/user/project", "/home/user/project")
  }

  test.each(["sudo ls", "doas cat /etc/shadow", "pkexec id", "systemctl restart nginx"])(
    "matches when the command escalates privileges: %s",
    (command) => {
      const trace = evaluatePolicy(capabilityOf(command), undefined, DEFAULT_CONFIG, rules)
      expect(trace.matchedRules.map((rule) => rule.id)).toEqual(["privilege-manual"])
      expect(trace.finalRoute).toBe("manual")
    },
  )

  test.each(["ls -la", "echo sudo"])(
    "does not match a command without a privilege-escalation fact: %s",
    (command) => {
      const trace = evaluatePolicy(capabilityOf(command), undefined, DEFAULT_CONFIG, rules)
      expect(trace.matchedRules).toEqual([])
      expect(trace.finalRoute).not.toBe("manual")
    },
  )

  test("does not match when there is no capability assessment at all", () => {
    const trace = evaluatePolicy(undefined, undefined, DEFAULT_CONFIG, rules)
    expect(trace.matchedRules).toEqual([])
  })
})
