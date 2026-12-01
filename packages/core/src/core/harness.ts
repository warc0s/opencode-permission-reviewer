import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { HarnessID } from "./contracts.ts"

/**
 * Harness family: the key of the per-harness section (`harnesses.<family>`)
 * in the shared and neutral project config files. Both OpenCode generations
 * share the "opencode" family because they read the same config files.
 */
export type HarnessFamily = "opencode" | "antigravity"

/** Every known family, in a stable order (used to validate config sections). */
export const HARNESS_FAMILIES: readonly HarnessFamily[] = Object.freeze(["opencode", "antigravity"])

/**
 * Static description of the harness the reviewer runs in. Profiles are frozen
 * values: the engine reads names and default paths from them instead of
 * hardcoding OpenCode, and adapters pass their profile to the loader.
 */
export interface HarnessProfile {
  /** Value persisted in audit records as `hostGeneration`. */
  readonly id: HarnessID
  /** Key of the `harnesses.<family>` config section. */
  readonly family: HarnessFamily
  /** Human-facing harness name ("OpenCode", "Antigravity"). */
  readonly displayName: string
  /** Command the user runs for this harness's CLI. */
  readonly cliName: string
  /** Harness-owned trusted global config file: absolute, or `~/…` (never read)
   *  when the home directory is not an absolute path. */
  readonly globalConfigPath: (home?: string) => string
  /** Harness-owned project config inside `directory` (untrusted: may only harden). */
  readonly projectConfigPath: (directory: string) => string
  /** Default audit log, `~`-prefixed; expanded by the audit writer. */
  readonly defaultAuditPath: string
}

/** Anchor for the trusted per-user config paths. A home that is not an
 *  absolute path (Node returns "" for `HOME=`, and a relative `HOME` is taken
 *  verbatim) would make `join` produce a path relative to the working
 *  directory, usually the repository under review, which would then be read as
 *  a TRUSTED layer. Such a home yields the literal, still relative `~` instead:
 *  messages stay readable, and the loader refuses every non-absolute trusted
 *  path (degrading the config) instead of reading it. */
function trustedHome(home: string): string {
  return isAbsolute(home) ? home : "~"
}

const opencodePaths = {
  globalConfigPath: (home: string = homedir()) =>
    join(trustedHome(home), ".config", "opencode", "permission-reviewer.jsonc"),
  projectConfigPath: (directory: string) =>
    join(directory, ".opencode", "permission-reviewer.jsonc"),
  defaultAuditPath: "~/.local/share/opencode/permission-reviewer-audit.jsonl",
} as const

export const OPENCODE_V1: HarnessProfile = Object.freeze({
  id: "v1",
  family: "opencode",
  displayName: "OpenCode",
  cliName: "opencode-permission-reviewer",
  ...opencodePaths,
})

/** Same files as V1: only the audited `hostGeneration` differs. */
export const OPENCODE_V2: HarnessProfile = Object.freeze({
  ...OPENCODE_V1,
  id: "v2",
})

export const ANTIGRAVITY: HarnessProfile = Object.freeze({
  id: "antigravity",
  family: "antigravity",
  displayName: "Antigravity",
  cliName: "antigravity-permission-reviewer",
  globalConfigPath: (home: string = homedir()) =>
    join(trustedHome(home), ".gemini", "config", "permission-reviewer.jsonc"),
  projectConfigPath: (directory: string) => join(directory, ".agents", "permission-reviewer.jsonc"),
  defaultAuditPath: "~/.local/share/permission-reviewer/audit.jsonl",
})

const PROFILES: Readonly<Record<HarnessID, HarnessProfile>> = Object.freeze({
  v1: OPENCODE_V1,
  v2: OPENCODE_V2,
  antigravity: ANTIGRAVITY,
})

/** Profile for a harness ID (e.g. `ReviewHost.harness`). */
export function harnessProfile(id: HarnessID): HarnessProfile {
  return PROFILES[id]
}

/** Trusted config shared by every harness (`harnesses.<family>` holds overrides). */
export function sharedConfigPath(home: string = homedir()): string {
  return join(trustedHome(home), ".config", "permission-reviewer", "config.jsonc")
}

/** Harness-neutral project config (untrusted: may only harden, like the harness one). */
export function neutralProjectConfigPath(directory: string): string {
  return join(directory, ".permission-reviewer.jsonc")
}
