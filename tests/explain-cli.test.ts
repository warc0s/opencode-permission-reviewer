import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

describe("explain CLI", () => {
  test("native inputs preserve evidence completeness without treating resources as shell commands", async () => {
    for (const input of [
      { action: "shell", resources: ["printf *"] },
      { action: "read", resources: ["file.txt"], input: { path: "file.txt" } },
    ]) {
      const proc = Bun.spawn({
        cmd: ["bun", "run", "src/cli/explain.ts", "--defaults"],
        cwd: import.meta.dir + "/..",
        stdin: new TextEncoder().encode(JSON.stringify(input)),
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(await proc.exited).toBe(0)
      const result = JSON.parse(await new Response(proc.stdout).text())
      expect(result.command).toBe("")
      expect(result.nativeAction).toBe(input.action)
      expect(result.actionEvidenceComplete).toBe(input.action === "read")
    }
  })

  test("parses a bash fixture and prints capability + policyTrace", async () => {
    // The effective config reads the developer's global and project
    // permission-reviewer.jsonc; an empty HOME and project keep a local
    // enforcementMode out of this assertion.
    const home = mkdtempSync(join(tmpdir(), "reviewer-explain-"))
    try {
      const proc = Bun.spawn({
        cmd: ["bun", "run", "src/cli/explain.ts", "--project", home],
        cwd: import.meta.dir + "/..",
        env: { ...process.env, HOME: home },
        stdin: new TextEncoder().encode(
          JSON.stringify({ permission: "bash", metadata: { command: "pip install x" } }),
        ),
        stdout: "pipe",
        stderr: "pipe",
      })
      const exitCode = await proc.exited
      const stdout = await new Response(proc.stdout).text()
      expect(exitCode).toBe(0)
      const parsed = JSON.parse(stdout)
      expect(parsed.permission).toBe("bash")
      expect(parsed.capability.actionClass.value).toBe("package-management")
      expect(parsed.configuration).toBe("effective")
      expect(parsed.policyTrace.mode).toBe("observe")
      expect(parsed.policyTrace.finalRoute).toBe("review")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("shows which path rule an edit matches", async () => {
    const home = mkdtempSync(join(tmpdir(), "reviewer-explain-"))
    try {
      mkdirSync(join(home, ".config", "opencode"), { recursive: true })
      writeFileSync(
        join(home, ".config", "opencode", "permission-reviewer.jsonc"),
        JSON.stringify({
          enforcementMode: "enforce",
          policyRules: [
            {
              id: "production",
              source: "global",
              when: { action: ["edit"], resource: ["infra/prod/**"] },
              effect: "deny",
              reason: "Production is changed by hand",
            },
          ],
        }),
      )
      for (const [path, expected] of [
        ["infra/prod/main.tf", "deny"],
        ["infra/dev/main.tf", "review"],
      ] as const) {
        const proc = Bun.spawn({
          cmd: ["bun", "run", "src/cli/explain.ts", "--project", home],
          cwd: import.meta.dir + "/..",
          env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config") },
          stdin: new TextEncoder().encode(JSON.stringify({ action: "edit", resources: [path] })),
          stdout: "pipe",
          stderr: "pipe",
        })
        expect(await proc.exited).toBe(0)
        const { policyTrace } = JSON.parse(await new Response(proc.stdout).text())
        expect(policyTrace.finalRoute).toBe(expected)
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("says when a command changes the protected configuration", async () => {
    for (const [command, expected] of [
      ["rm ~/.config/opencode/opencode.json", true],
      ["cat ~/.config/opencode/opencode.json", false],
    ] as const) {
      const proc = Bun.spawn({
        cmd: ["bun", "run", "src/cli/explain.ts", "--defaults"],
        cwd: import.meta.dir + "/..",
        stdin: new TextEncoder().encode(
          JSON.stringify({ permission: "bash", metadata: { command } }),
        ),
        stdout: "pipe",
      })
      const result = JSON.parse(await new Response(proc.stdout).text())
      expect("protectedConfig" in result, command).toBe(expected)
    }
  })

  test("exits 2 on invalid JSON", async () => {
    const proc = Bun.spawn({
      cmd: ["bun", "run", "src/cli/explain.ts"],
      cwd: import.meta.dir + "/..",
      stdin: new TextEncoder().encode("not json"),
      stdout: "pipe",
      stderr: "pipe",
    })
    const exitCode = await proc.exited
    expect(exitCode).toBe(2)
  })

  test("exits 2 on missing permission field", async () => {
    const proc = Bun.spawn({
      cmd: ["bun", "run", "src/cli/explain.ts"],
      cwd: import.meta.dir + "/..",
      stdin: new TextEncoder().encode(JSON.stringify({ foo: "bar" })),
      stdout: "pipe",
      stderr: "pipe",
    })
    const exitCode = await proc.exited
    expect(exitCode).toBe(2)
  })

  test("non-bash permission yields null capability", async () => {
    const proc = Bun.spawn({
      cmd: ["bun", "run", "src/cli/explain.ts"],
      cwd: import.meta.dir + "/..",
      stdin: new TextEncoder().encode(
        JSON.stringify({ permission: "edit", patterns: ["file.txt"] }),
      ),
      stdout: "pipe",
      stderr: "pipe",
    })
    const exitCode = await proc.exited
    const stdout = await new Response(proc.stdout).text()
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(stdout)
    expect(parsed.capability).toBeNull()
  })
})
