import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Build the publishable CLI bundle and check its shape: an executable Bun
// entry with the private engine inlined and nothing from OpenCode or its UI
// stack. Nothing is packed or published.
const PACKAGE = join(import.meta.dir, "..")
const CLI = join(PACKAGE, "dist", "cli.js")
const home = mkdtempSync(join(tmpdir(), "agy-build-smoke-"))

let built = false
function buildOnce(): string {
  if (!built) {
    const build = Bun.spawnSync({
      cmd: [process.execPath, "run", "build"],
      cwd: PACKAGE,
      stdout: "ignore",
      stderr: "pipe",
    })
    expect(build.exitCode, build.stderr.toString()).toBe(0)
    built = true
  }
  return readFileSync(CLI, "utf8")
}

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

describe("antigravity build", () => {
  test("dist/cli.js starts with the Bun shebang", () => {
    expect(buildOnce().startsWith("#!/usr/bin/env bun\n")).toBe(true)
  }, 120_000)

  test("the bundle names neither the private engine nor OpenCode, OpenTUI, or Solid", () => {
    const bundle = buildOnce()
    expect(bundle).not.toContain("@permission-reviewer")
    expect(bundle).not.toMatch(
      /(?:from|import|require)\s*\(?\s*["'](?:@opencode[^/"']*\/|@opentui\/|solid-js(?:\/|["']))/,
    )
  }, 120_000)

  test("the built CLI prints its usage and exits 0 with an isolated HOME", () => {
    buildOnce()
    const run = Bun.spawnSync({
      cmd: [process.execPath, CLI, "--help"],
      cwd: home,
      // Only a temp HOME and PATH: no API keys, no real config, no network.
      // A fixed system PATH: never a user-installed `opencode` that could reach a
      // real background service and spend a model call.
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(run.exitCode).toBe(0)
    expect(run.stderr.toString()).toContain("Usage:")
  }, 120_000)
})
