import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

// The review engine must stay harness-independent: only the OpenCode side may
// reach into src/opencode/ or the OpenCode/OpenTUI/Solid packages, and only the
// Antigravity side into src/antigravity/. The Antigravity adapter is a host of
// its own: it may use the engine but nothing from OpenCode.
const SRC = resolve(import.meta.dir, "../src")
const OPENCODE_DIR = join(SRC, "opencode")
const ANTIGRAVITY_DIR = join(SRC, "antigravity")
const HOST_SIDE_DIRS = ["opencode", "cli", "ui", "antigravity"]
const HOST_SIDE_FILES = ["index.ts", "tui.tsx", "runtime.ts"]
const FORBIDDEN_PACKAGE = /^(@opencode[^/]*\/|@opentui\/|solid-js(\/|$))/

const SPECIFIER =
  /(?:\bimport|\bexport)\s[^"'`;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx|mts|cts|js|jsx)$/.test(entry.name) ? [path] : []
  })
}

function isHostSide(file: string): boolean {
  const rel = relative(SRC, file).split(sep)
  if (rel.length > 1) return HOST_SIDE_DIRS.includes(rel[0]!)
  return HOST_SIDE_FILES.includes(rel[0]!)
}

function specifiers(source: string): string[] {
  return [...source.matchAll(SPECIFIER)].map((match) => (match[1] ?? match[2] ?? match[3])!)
}

function inside(target: string, dir: string): boolean {
  return target === dir || target.startsWith(dir + sep)
}

function violation(file: string, specifier: string): boolean {
  if (FORBIDDEN_PACKAGE.test(specifier)) return true
  if (!specifier.startsWith(".")) return false
  const target = resolve(dirname(file), specifier)
  return inside(target, OPENCODE_DIR) || inside(target, ANTIGRAVITY_DIR)
}

/** Every source file reachable from `entry` through relative imports, plus
 *  the bare package specifiers they use. */
function reachable(entry: string): { files: string[]; packages: string[] } {
  const files = new Set<string>()
  const packages = new Set<string>()
  const pending = [entry]
  while (pending.length > 0) {
    const file = pending.pop()!
    if (files.has(file)) continue
    files.add(file)
    for (const specifier of specifiers(readFileSync(file, "utf8"))) {
      if (!specifier.startsWith(".")) {
        packages.add(specifier)
        continue
      }
      const target = resolve(dirname(file), specifier)
      if (/\.(ts|tsx)$/.test(target)) pending.push(target)
    }
  }
  return { files: [...files], packages: [...packages] }
}

describe("core boundary", () => {
  test("the specifier scanner sees every import form", () => {
    const sample = [
      'import type { A } from "../opencode/types.ts"',
      'import {\n  B,\n  C,\n} from "@opencode-ai/plugin"',
      'export { D } from "@opentui/core"',
      'export * from "solid-js/store"',
      'import "./side-effect.ts"',
      'const lazy = await import("../opencode/v1/context-reader.ts")',
    ].join("\n")
    expect(specifiers(sample)).toEqual([
      "../opencode/types.ts",
      "@opencode-ai/plugin",
      "@opentui/core",
      "solid-js/store",
      "./side-effect.ts",
      "../opencode/v1/context-reader.ts",
    ])
    const engineFile = join(SRC, "core", "x.ts")
    expect(violation(engineFile, "../opencode/types.ts")).toBe(true)
    expect(violation(engineFile, "@opencode/plugin")).toBe(true)
    expect(violation(engineFile, "@opentui/solid")).toBe(true)
    expect(violation(engineFile, "solid-js")).toBe(true)
    expect(violation(engineFile, "./ports.ts")).toBe(false)
    expect(violation(engineFile, "../opencode-like.ts")).toBe(false)
    expect(violation(engineFile, "../antigravity/hook.ts")).toBe(true)
    expect(violation(engineFile, "../antigravity-like.ts")).toBe(false)
  })

  test("engine modules never import OpenCode code or host UI packages", () => {
    const engine = sourceFiles(SRC).filter((file) => !isHostSide(file))
    expect(engine.length).toBeGreaterThan(0)
    const offenders = engine.flatMap((file) =>
      specifiers(readFileSync(file, "utf8"))
        .filter((specifier) => violation(file, specifier))
        .map((specifier) => `${relative(SRC, file)} -> ${specifier}`),
    )
    expect(offenders).toEqual([])
  })

  test("the Antigravity adapter never reaches OpenCode code or host UI packages", () => {
    const entries = sourceFiles(ANTIGRAVITY_DIR)
    expect(entries.length).toBeGreaterThan(0)
    const offenders = entries.flatMap((entry) => {
      const graph = reachable(entry)
      return [
        ...graph.files
          .filter(
            (file) =>
              inside(file, OPENCODE_DIR) || (isHostSide(file) && !inside(file, ANTIGRAVITY_DIR)),
          )
          .map((file) => `${relative(SRC, entry)} reaches ${relative(SRC, file)}`),
        ...graph.packages
          .filter((specifier) => FORBIDDEN_PACKAGE.test(specifier))
          .map((specifier) => `${relative(SRC, entry)} reaches ${specifier}`),
      ]
    })
    expect([...new Set(offenders)]).toEqual([])
  })
})
