import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

// The review engine (packages/core) must stay harness-independent: it may not
// reach any adapter package, OpenCode/OpenTUI/Solid, or anything outside its
// own sources. Each adapter imports the engine only through the private
// `@permission-reviewer/core` workspace specifier and never reaches the other
// adapter. The Antigravity adapter is a host of its own: it may use the
// engine but nothing from OpenCode.
const PACKAGES = resolve(import.meta.dir, "../packages")
const CORE_SRC = join(PACKAGES, "core", "src")
const OPENCODE = join(PACKAGES, "opencode")
const ANTIGRAVITY = join(PACKAGES, "antigravity")
const FORBIDDEN_PACKAGE = /^(@opencode[^/]*\/|@opentui\/|solid-js(\/|$))/
const ADAPTER_PACKAGE =
  /^(opencode-permission-reviewer|antigravity-permission-reviewer)(\/|$)|^@permission-reviewer\//
const CORE_SPECIFIER = "@permission-reviewer/core/"

const SPECIFIER =
  /(?:\bimport|\bexport)\s[^"'`;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx|mts|cts|js|jsx)$/.test(entry.name) ? [path] : []
  })
}

function specifiers(source: string): string[] {
  return [...source.matchAll(SPECIFIER)].map((match) => (match[1] ?? match[2] ?? match[3])!)
}

function inside(target: string, dir: string): boolean {
  return target === dir || target.startsWith(dir + sep)
}

/** Engine sources: no host package, no adapter, nothing outside core/src. */
function engineViolation(file: string, specifier: string): boolean {
  if (FORBIDDEN_PACKAGE.test(specifier) || ADAPTER_PACKAGE.test(specifier)) return true
  if (!specifier.startsWith(".")) return false
  return !inside(resolve(dirname(file), specifier), CORE_SRC)
}

/** Adapter sources: relative imports stay inside the adapter's own package,
 *  the engine is reached only through the workspace specifier, and no
 *  adapter names the other one. */
function adapterViolation(
  file: string,
  specifier: string,
  own: string,
  forbidHostPackages: boolean,
): boolean {
  if (forbidHostPackages && FORBIDDEN_PACKAGE.test(specifier)) return true
  if (specifier.startsWith(CORE_SPECIFIER)) return false
  if (ADAPTER_PACKAGE.test(specifier)) return true
  if (!specifier.startsWith(".")) return false
  return !inside(resolve(dirname(file), specifier), own)
}

/** Resolve a workspace engine specifier to its file inside core/src. */
function coreFile(specifier: string): string {
  return join(CORE_SRC, specifier.slice(CORE_SPECIFIER.length))
}

/** Every source file reachable from `entry` through relative or workspace
 *  imports, plus the bare package specifiers they use. */
function reachable(entry: string): { files: string[]; packages: string[] } {
  const files = new Set<string>()
  const packages = new Set<string>()
  const pending = [entry]
  while (pending.length > 0) {
    const file = pending.pop()!
    if (files.has(file)) continue
    files.add(file)
    for (const specifier of specifiers(readFileSync(file, "utf8"))) {
      const target = specifier.startsWith(CORE_SPECIFIER)
        ? coreFile(specifier)
        : specifier.startsWith(".")
          ? resolve(dirname(file), specifier)
          : undefined
      if (target === undefined) {
        packages.add(specifier)
        continue
      }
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
    const engineFile = join(CORE_SRC, "core", "x.ts")
    expect(engineViolation(engineFile, "@opencode/plugin")).toBe(true)
    expect(engineViolation(engineFile, "@opentui/solid")).toBe(true)
    expect(engineViolation(engineFile, "solid-js")).toBe(true)
    expect(engineViolation(engineFile, "./ports.ts")).toBe(false)
    expect(engineViolation(engineFile, "../config.ts")).toBe(false)
    expect(engineViolation(engineFile, "../../package.json")).toBe(true)
    expect(engineViolation(engineFile, "../../../opencode/src/runtime.ts")).toBe(true)
    expect(engineViolation(engineFile, "opencode-permission-reviewer")).toBe(true)
    expect(engineViolation(engineFile, "antigravity-permission-reviewer/package.json")).toBe(true)
    expect(engineViolation(engineFile, "@permission-reviewer/core/config.ts")).toBe(true)
    expect(engineViolation(engineFile, "@typesafe-ai/sdk")).toBe(false)

    const opencodeFile = join(OPENCODE, "src", "opencode", "v2", "x.ts")
    expect(adapterViolation(opencodeFile, "../../../package.json", OPENCODE, false)).toBe(false)
    expect(
      adapterViolation(opencodeFile, "@permission-reviewer/core/types.ts", OPENCODE, false),
    ).toBe(false)
    expect(adapterViolation(opencodeFile, "@opentui/core", OPENCODE, false)).toBe(false)
    expect(adapterViolation(opencodeFile, "../../../../core/src/types.ts", OPENCODE, false)).toBe(
      true,
    )
    expect(
      adapterViolation(opencodeFile, "../../../../antigravity/src/hook.ts", OPENCODE, false),
    ).toBe(true)
    expect(adapterViolation(opencodeFile, "antigravity-permission-reviewer", OPENCODE, false)).toBe(
      true,
    )

    const antigravityFile = join(ANTIGRAVITY, "src", "x.ts")
    expect(adapterViolation(antigravityFile, "../package.json", ANTIGRAVITY, true)).toBe(false)
    expect(adapterViolation(antigravityFile, "@opencode/plugin", ANTIGRAVITY, true)).toBe(true)
    expect(adapterViolation(antigravityFile, "solid-js", ANTIGRAVITY, true)).toBe(true)
    expect(adapterViolation(antigravityFile, "../../opencode/src/x.ts", ANTIGRAVITY, true)).toBe(
      true,
    )
  })

  test("engine modules never import adapters, host packages, or files outside core", () => {
    const engine = sourceFiles(CORE_SRC)
    expect(engine.length).toBeGreaterThan(0)
    const offenders = engine.flatMap((file) =>
      specifiers(readFileSync(file, "utf8"))
        .filter((specifier) => engineViolation(file, specifier))
        .map((specifier) => `${relative(PACKAGES, file)} -> ${specifier}`),
    )
    expect(offenders).toEqual([])
  })

  test("the OpenCode adapter stays inside its package and reaches the engine by name", () => {
    const files = sourceFiles(join(OPENCODE, "src"))
    expect(files.length).toBeGreaterThan(0)
    const offenders = files.flatMap((file) =>
      specifiers(readFileSync(file, "utf8"))
        .filter((specifier) => adapterViolation(file, specifier, OPENCODE, false))
        .map((specifier) => `${relative(PACKAGES, file)} -> ${specifier}`),
    )
    expect(offenders).toEqual([])
  })

  test("the Antigravity adapter never reaches OpenCode code or host UI packages", () => {
    const entries = sourceFiles(join(ANTIGRAVITY, "src"))
    expect(entries.length).toBeGreaterThan(0)
    const direct = entries.flatMap((file) =>
      specifiers(readFileSync(file, "utf8"))
        .filter((specifier) => adapterViolation(file, specifier, ANTIGRAVITY, true))
        .map((specifier) => `${relative(PACKAGES, file)} -> ${specifier}`),
    )
    expect(direct).toEqual([])
    const offenders = entries.flatMap((entry) => {
      const graph = reachable(entry)
      return [
        ...graph.files
          .filter((file) => !inside(file, ANTIGRAVITY) && !inside(file, CORE_SRC))
          .map((file) => `${relative(PACKAGES, entry)} reaches ${relative(PACKAGES, file)}`),
        ...graph.packages
          .filter((specifier) => FORBIDDEN_PACKAGE.test(specifier))
          .map((specifier) => `${relative(PACKAGES, entry)} reaches ${specifier}`),
      ]
    })
    expect([...new Set(offenders)]).toEqual([])
  })

  test("the workspace specifier and the real path load one engine module", async () => {
    // The test preload isolates HOME through this singleton; a second copy
    // would let adapter tests read the developer's real configuration.
    const bySpecifier = await import("@permission-reviewer/core/config/loader.ts")
    const byPath = await import(join(CORE_SRC, "config", "loader.ts"))
    expect(bySpecifier).toBe(byPath)
  })
})
