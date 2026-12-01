import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isolateGlobalConfigPathsForTests } from "../../src/config/loader.ts"

// Preloaded by `bun test` (bunfig.toml): the trusted global configs (shared and
// harness-owned) default to files in an empty temp directory, so no test ever
// reads the developer's real HOME. Tests that need a global layer still set it
// with setGlobalConfigPathForTests / setSharedConfigPathForTests, and clearing
// those overrides falls back here, not to HOME.
const root = mkdtempSync(join(tmpdir(), "reviewer-isolated-config-"))
isolateGlobalConfigPathsForTests(root)
process.on("exit", () => rmSync(root, { recursive: true, force: true }))
