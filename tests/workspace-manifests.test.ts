import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

// Guards for the workspace layout: the root and the engine stay private, the
// engine's runtime dependencies travel with every adapter that bundles it,
// shared dependencies are pinned identically everywhere, and no published
// manifest names the private engine (consumers could not resolve it).
type Manifest = {
  name: string
  private?: boolean
  workspaces?: string[]
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

const ROOT = resolve(import.meta.dir, "..")
const read = (path: string): Manifest =>
  JSON.parse(readFileSync(join(ROOT, path), "utf8")) as Manifest

const root = read("package.json")
const core = read("packages/core/package.json")
const adapters = {
  opencode: read("packages/opencode/package.json"),
  antigravity: read("packages/antigravity/package.json"),
}
const members = [core, ...Object.values(adapters)]

function allDependencies(manifest: Manifest): Record<string, string> {
  return {
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  }
}

describe("workspace manifests", () => {
  test("the root is a private workspace over packages/*", () => {
    expect(root.private).toBe(true)
    expect(root.workspaces).toEqual(["packages/*"])
    expect(root.name).not.toBe(adapters.opencode.name)
  })

  test("the engine package is private", () => {
    expect(core.name).toBe("@permission-reviewer/core")
    expect(core.private).toBe(true)
  })

  test("every adapter declares the engine's runtime dependencies with the same pin", () => {
    const engineDependencies = Object.entries(core.dependencies ?? {})
    expect(engineDependencies.length).toBeGreaterThan(0)
    for (const [name, adapter] of Object.entries(adapters)) {
      for (const [dependency, version] of engineDependencies) {
        expect({ adapter: name, dependency, version: adapter.dependencies?.[dependency] }).toEqual({
          adapter: name,
          dependency,
          version,
        })
      }
    }
  })

  test("a dependency shared between packages has the same pin everywhere", () => {
    const pins = new Map<string, Map<string, string>>()
    for (const manifest of members) {
      for (const [dependency, version] of Object.entries(manifest.dependencies ?? {})) {
        const byPackage = pins.get(dependency) ?? new Map<string, string>()
        byPackage.set(manifest.name, version)
        pins.set(dependency, byPackage)
      }
    }
    const conflicts = [...pins]
      .filter(([, byPackage]) => new Set(byPackage.values()).size > 1)
      .map(([dependency, byPackage]) => `${dependency}: ${JSON.stringify([...byPackage])}`)
    expect(conflicts).toEqual([])
  })

  test("no package manifest declares the private engine or a workspace protocol", () => {
    for (const manifest of members) {
      const dependencies = allDependencies(manifest)
      expect(
        Object.keys(dependencies).filter((name) => name.startsWith("@permission-reviewer/")),
      ).toEqual([])
      expect(
        Object.entries(dependencies).filter(([, version]) => version.startsWith("workspace:")),
      ).toEqual([])
    }
  })

  test("the Antigravity adapter depends on nothing from OpenCode or its UI stack", () => {
    const dependencies = Object.keys(allDependencies(adapters.antigravity))
    expect(
      dependencies.filter((name) => /^(@opencode|@opentui)/.test(name) || name === "solid-js"),
    ).toEqual([])
  })
})
