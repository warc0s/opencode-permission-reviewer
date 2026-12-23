import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { countInvalidPolicyRules, DEFAULT_CONFIG, resolveConfig } from "../src/config.ts"
import { evaluatePolicy } from "../src/policy/policy-engine.ts"
import { resolvePolicyTarget } from "../src/policy/request-target.ts"
import type { PermissionRequest, PolicyCondition, PolicyRule } from "../src/types.ts"

const worktree = realpathSync(mkdtempSync(join(tmpdir(), "reviewer-target-")))
const directory = join(worktree, "packages", "web")
mkdirSync(directory, { recursive: true })
mkdirSync(join(worktree, "infra", "prod"), { recursive: true })
symlinkSync(join(worktree, "infra", "prod"), join(directory, "shortcut"))
afterAll(() => rmSync(worktree, { recursive: true, force: true }))

const rule = (when: PolicyCondition, effect: PolicyRule["effect"] = "deny"): PolicyRule => ({
  id: "r",
  source: "global",
  when,
  effect,
  reason: "Fixture rule",
})

async function route(
  policy: PolicyRule,
  permission: string,
  patterns: string[],
  metadata: Record<string, unknown> = {},
) {
  const request: PermissionRequest = {
    id: "p",
    sessionID: "s",
    permission,
    patterns,
    always: [],
    metadata,
  }
  const target = await resolvePolicyTarget(request, { directory, worktree }, [policy])
  return evaluatePolicy(undefined, undefined, DEFAULT_CONFIG, [policy], target).finalRoute
}

describe("path rules", () => {
  const production = rule({ action: ["edit"], resource: ["infra/prod/**"] })

  test("a path matches however the request writes it", async () => {
    for (const path of [
      "infra/prod/main.tf",
      "../../infra/prod/main.tf",
      "docs/../infra/prod/main.tf",
      join(worktree, "infra/prod/main.tf"),
      "shortcut/main.tf",
      "shortcut/new/deep.tf",
      "Infra/Prod/main.tf",
      "infra\\prod\\main.tf",
    ])
      expect([path, await route(production, "edit", [path])]).toEqual([path, "deny"])
    for (const path of ["infra/staging/main.tf", "docs/infra/prod.md", "infra/production/a.tf"])
      expect([path, await route(production, "edit", [path])]).toEqual([path, "review"])
  })

  test("one matching file decides a patch, also when it is only a move destination", async () => {
    expect(await route(production, "edit", ["src/a.ts", "infra/prod/main.tf"])).toBe("deny")
    const files = [
      { filePath: join(worktree, "src/a.tf"), movePath: join(worktree, "infra/prod/a.tf") },
    ]
    expect(await route(production, "edit", ["src/a.tf"], { files })).toBe("deny")
    expect(await route(production, "edit", ["src/a.tf"], { files: [null, {}] })).toBe("review")
  })

  test("an allow rule must cover every file", async () => {
    const docs = rule({ resource: ["docs/**"] }, "allow")
    expect(await route(docs, "edit", ["docs/a.md", "docs/b.md"])).toBe("allow")
    expect(await route(docs, "edit", ["docs/a.md", "src/a.ts"])).toBe("review")
    expect(await route(docs, "edit", [])).toBe("review")
  })

  test("patterns can be absolute, start at the home directory, or cross directories", async () => {
    const ssh = join(homedir(), ".ssh", "config")
    for (const pattern of ["~/.ssh/*", "$HOME/.ssh/*", join(homedir(), ".ssh", "*"), "*/.ssh/*"])
      expect(await route(rule({ resource: [pattern] }), "edit", [ssh])).toBe("deny")
    expect(await route(rule({ resource: ["./infra/pro?/*"] }), "edit", ["infra/prod/a"])).toBe(
      "deny",
    )
    expect(await route(rule({ resource: ["app/[id]/*"] }), "edit", ["app/[id]/a.ts"])).toBe("deny")
    expect(await route(rule({ resource: ["app/[id]/*"] }), "edit", ["app/i/a.ts"])).toBe("review")
  })
})

describe("action rules", () => {
  test("host and tool names of one permission are the same action", async () => {
    for (const [name, permission] of [
      ["shell", "bash"],
      ["bash", "bash"],
      ["subagent", "task"],
      ["write", "edit"],
      ["apply_patch", "edit"],
      ["github_*", "github_create_issue"],
    ] as const)
      expect(await route(rule({ action: [name] }), permission, ["x"])).toBe("deny")
    expect(await route(rule({ action: ["edit"] }), "bash", ["x"])).toBe("review")
    expect(await route(rule({ action: ["edit"], deletion: true }), "edit", ["x"])).toBe("review")
  })

  test("other resources match as the text the host reports", async () => {
    const push = rule({ action: ["shell"], resource: ["git push *"] })
    expect(await route(push, "bash", ["git status", "git push origin main"])).toBe("deny")
    expect(await route(push, "bash", ["git push"])).toBe("deny")
    expect(await route(push, "bash", ["git pushy"])).toBe("review")
    const site = rule({ resource: ["https://example.com/*"] })
    expect(await route(site, "webfetch", ["https://example.com/a"])).toBe("deny")
  })

  test("a pattern with many wildcards stays fast", async () => {
    const policy = rule({ resource: ["*a".repeat(40) + "b"] })
    const started = performance.now()
    expect(await route(policy, "bash", ["a".repeat(20_000)])).toBe("review")
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})

test("only non-empty lists of clean patterns are valid", () => {
  const rules = (when: unknown) => [{ ...rule({}), when }]
  expect(countInvalidPolicyRules(rules({ action: ["edit"], resource: ["infra/**"] }))).toBe(0)
  expect(resolveConfig({ policyRules: rules({ resource: ["a"] }) }).policyRules).toHaveLength(1)
  for (const value of ["infra/**", [], [""], [" infra/**"], [1], null])
    for (const key of ["action", "resource"])
      expect([key, value, countInvalidPolicyRules(rules({ [key]: value }))]).toEqual([
        key,
        value,
        1,
      ])
})

test("too many paths fail the review instead of skipping the rule", async () => {
  const many = Array.from({ length: 2_001 }, (_, index) => `src/${index}.ts`)
  expect(route(rule({ resource: ["infra/**"] }), "edit", many)).rejects.toThrow("Too many paths")
})
