import { createHash } from "node:crypto"
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs"
import { join } from "node:path"
import { parseJsoncStrict } from "./jsonc.ts"
import {
  OPENCODE_V1,
  neutralProjectConfigPath,
  sharedConfigPath as defaultSharedConfigPath,
  type HarnessFamily,
  type HarnessProfile,
} from "../core/harness.ts"
import {
  countInvalidPolicyRules,
  resolveConfig,
  DEFAULT_CONFIG,
  DEFAULT_RISK_POLICY,
  isValidEscalationReviewer,
} from "../config.ts"
import type { PolicyRule, ReviewerConfig } from "../types.ts"
import type { InlineOptionsTrust } from "./sources.ts"

const O_RDONLY = typeof fsConstants.O_RDONLY === "number" ? fsConstants.O_RDONLY : 0
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0
const O_NONBLOCK = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0

/** Cap on a single config file read: the project layer is repository-controlled
 *  and read at startup, so an unbounded read lets a committed symlink to an
 *  endless source exhaust memory. A file over the cap is treated like any
 *  other unreadable layer (warned about and ignored). */
const CONFIG_READ_CAP_BYTES = 1024 * 1024

export type LayerStatus = "missing" | "ok" | "read-error" | "malformed"

interface ConfigLayer {
  raw: Record<string, unknown>
  status: LayerStatus
  /** First 16 hex chars of the SHA-256 of the bytes read (diagnostics only). */
  sha256?: string
  /** Set when the file exists but could not be interpreted; a silently
   *  unreadable trusted layer must be visible, not indistinguishable from an
   *  absent one. */
  warning?: string
}

/** Read a JSONC config file. A missing file is the common case (status
 *  "missing", no warning). A file that exists but cannot be read or parsed
 *  keeps the plugin working with an empty layer, but the status lets the
 *  caller treat an unusable TRUSTED layer as a fail-closed condition rather
 *  than silently falling back to defaults.
 *
 *  The read goes through an explicitly opened descriptor: O_NOFOLLOW rejects
 *  a symlinked layer (a committed link to a FIFO would otherwise hang startup
 *  and a link to an endless source would exhaust memory), O_NONBLOCK keeps a
 *  FIFO from blocking before fstat can reject it, fstat requires a regular
 *  file, and the byte cap bounds the read. */
function readConfigLayer(path: string): ConfigLayer {
  const read = readLayerText(path)
  if (!("text" in read)) return read
  const sha256 = createHash("sha256").update(read.text).digest("hex").slice(0, 16)
  try {
    return { raw: parseJsoncStrict(read.text), status: "ok", sha256 }
  } catch (error) {
    return {
      raw: {},
      status: "malformed",
      sha256,
      warning: `permission-reviewer config at ${path} is malformed and was ignored (${error instanceof Error ? error.message : String(error)})`,
    }
  }
}

/** Read at most the capped bytes through the open descriptor. A missing file
 *  is the common case (status "missing", no warning); anything else that
 *  prevents honoring the layer degrades to the same warn-and-ignore outcome
 *  the loader already uses for malformed files. Never throws. */
function readLayerText(path: string): ConfigLayer | { status: "ok"; text: string } {
  const readError = (warning: string): ConfigLayer => ({ raw: {}, status: "read-error", warning })
  let fd: number | undefined
  try {
    try {
      // Read-only descriptor open of an existing config path; no file is
      // created here and the descriptor must pass the regular-file check below.
      // codeql[js/insecure-temporary-file]
      fd = openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code === "ENOENT") return { raw: {}, status: "missing" }
      return readError(
        `permission-reviewer config at ${path} exists but could not be read (${code ?? "unknown error"}); the layer was ignored`,
      )
    }
    const info = fstatSync(fd)
    if (!info.isFile()) {
      return readError(
        `permission-reviewer config at ${path} is not a regular file and was ignored`,
      )
    }
    if (info.size > CONFIG_READ_CAP_BYTES) {
      return readError(
        `permission-reviewer config at ${path} exceeds the size limit (${CONFIG_READ_CAP_BYTES} bytes) and was ignored`,
      )
    }
    const length = info.size
    const buffer = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, read)
      if (count === 0) break
      read += count
    }
    // A concurrent shrink can end the read early; decode only the bytes
    // actually read so no zero-padding leaks into the parser.
    const text = (read < length ? buffer.subarray(0, read) : buffer).toString("utf8")
    return { status: "ok", text }
  } catch (error) {
    const code = (error as { code?: unknown }).code
    return readError(
      `permission-reviewer config at ${path} exists but could not be read (${code ?? "unknown error"}); the layer was ignored`,
    )
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Best effort; the read already succeeded or failed on its own.
      }
    }
  }
}

/** Optional overrides used by unit tests so a developer's personal global
 *  configs cannot leak into loader assertions. Production never sets them and
 *  always uses the real paths. */
let globalConfigPathOverride: string | undefined
let sharedConfigPathOverride: string | undefined
/** Test-only fallback the overrides reset to (installed by the test preload),
 *  so clearing an override never re-exposes the developer's real HOME. */
let testPathBaseline: { global: string; shared: string } | undefined

/** Path to the harness-owned global user config. Exposed for testability. A
 *  test override applies to every harness. */
export function globalConfigPath(harness: HarnessProfile = OPENCODE_V1): string {
  return globalConfigPathOverride ?? testPathBaseline?.global ?? harness.globalConfigPath()
}

/** Test-only: redirect (or clear) the harness-owned global config path. */
export function setGlobalConfigPathForTests(path: string | undefined): void {
  globalConfigPathOverride = path
}

/** Path to the config shared by every harness. Exposed for testability. */
export function sharedConfigPath(): string {
  return sharedConfigPathOverride ?? testPathBaseline?.shared ?? defaultSharedConfigPath()
}

/** Test-only: redirect (or clear) the shared config path. */
export function setSharedConfigPathForTests(path: string | undefined): void {
  sharedConfigPathOverride = path
}

/** Test-only: point both global paths at files under `root` (which tests never
 *  create) whenever no explicit override is set. Pass undefined to restore the
 *  real HOME paths. */
export function isolateGlobalConfigPathsForTests(root: string | undefined): void {
  testPathBaseline =
    root === undefined
      ? undefined
      : {
          global: join(root, "harness-global", "permission-reviewer.jsonc"),
          shared: join(root, "shared", "config.jsonc"),
        }
}

/** Path to the harness-owned project config. Exposed for testability. */
export function projectConfigPath(
  directory: string,
  harness: HarnessProfile = OPENCODE_V1,
): string {
  return harness.projectConfigPath(directory)
}

export { neutralProjectConfigPath }

/** The four config FILES a harness reads, already read and parsed. The single
 *  place that decides which paths make up the layers: both loadResolvedConfig
 *  and describeConfigLayers start here. */
interface LayerFiles {
  shared: { path: string; layer: ConfigLayer }
  global: { path: string; layer: ConfigLayer }
  neutralProject?: { path: string; layer: ConfigLayer }
  project?: { path: string; layer: ConfigLayer }
}

function readLayerFiles(directory: string | undefined, harness: HarnessProfile): LayerFiles {
  const at = (path: string) => ({ path, layer: readConfigLayer(path) })
  return {
    shared: at(sharedConfigPath()),
    global: at(globalConfigPath(harness)),
    ...(directory === undefined
      ? {}
      : {
          neutralProject: at(neutralProjectConfigPath(directory)),
          project: at(projectConfigPath(directory, harness)),
        }),
  }
}

/** Identifier of one config layer, in precedence order (lowest first). */
export type ConfigLayerID =
  "shared" | "shared-section" | "global" | "neutral-project" | "neutral-project-section" | "project"

/** Diagnostic view of one config layer (see describeConfigLayers). */
export interface ConfigLayerDescription {
  id: ConfigLayerID
  /** Human label, the same wording the loader uses in its warnings. */
  label: string
  /** File the layer lives in. Section layers name their file plus
   *  `#harnesses.<family>`. */
  path: string
  /** Trusted layers override; untrusted (project) layers may only harden. */
  trusted: boolean
  /** "missing": absent (or, for a section, not declared). "malformed": the file
   *  does not parse, or the section/`harnesses` container is not an object.
   *  "read-error": exists but could not be read (symlink, not a regular file,
   *  over the size cap, permissions). A section inherits its file's
   *  malformed/read-error status, since it cannot be honored either. */
  status: LayerStatus
  /** First 16 hex chars of the file's SHA-256, when its bytes could be read. */
  sha256: string | null
  /** Why the layer is not honored, when status is malformed or read-error. */
  detail?: string
}

/** Every layer the loader considers for `harness` in `directory`, in the order
 *  it applies them (lowest precedence first), with each layer's status. Pure
 *  introspection: it reads the same files loadResolvedConfig reads but never
 *  warns or resolves. Inline options are not a file and are not listed (they
 *  sit between "global" and "neutral-project"). Project layers are omitted when
 *  `directory` is undefined, exactly as the loader skips them. */
export function describeConfigLayers(
  directory: string | undefined,
  harness: HarnessProfile = OPENCODE_V1,
): ConfigLayerDescription[] {
  const family = harness.family
  const files = readLayerFiles(directory, harness)
  const fileEntry = (
    id: ConfigLayerID,
    label: string,
    trusted: boolean,
    file: { path: string; layer: ConfigLayer },
  ): ConfigLayerDescription => ({
    id,
    label,
    path: file.path,
    trusted,
    status: file.layer.status,
    sha256: file.layer.sha256 ?? null,
    ...(file.layer.warning === undefined ? {} : { detail: file.layer.warning }),
  })
  const sectionEntry = (
    id: ConfigLayerID,
    label: string,
    trusted: boolean,
    file: { path: string; layer: ConfigLayer },
  ): ConfigLayerDescription => {
    const base = {
      id,
      label,
      path: `${file.path}#harnesses.${family}`,
      trusted,
      sha256: file.layer.sha256 ?? null,
    }
    if (file.layer.status !== "ok") {
      return {
        ...base,
        status: file.layer.status,
        ...(file.layer.warning === undefined ? {} : { detail: file.layer.warning }),
      }
    }
    const split = splitHarnessSection(file.layer.raw, family)
    if (split.error !== undefined) return { ...base, status: "malformed", detail: split.error }
    return { ...base, status: split.section === undefined ? "missing" : "ok" }
  }

  const layers = [
    fileEntry("shared", "shared config", true, files.shared),
    sectionEntry("shared-section", `shared config harnesses.${family} section`, true, files.shared),
    fileEntry("global", "global config", true, files.global),
  ]
  if (files.neutralProject !== undefined && files.project !== undefined) {
    layers.push(
      fileEntry("neutral-project", "neutral project config", false, files.neutralProject),
      sectionEntry(
        "neutral-project-section",
        `neutral project config harnesses.${family} section`,
        false,
        files.neutralProject,
      ),
      fileEntry("project", "project config", false, files.project),
    )
  }
  return layers
}

/** Fields managed by the trust boundary. For these, the boundary's output is
 *  final: the project layer may only tighten them against the trusted
 *  baseline (which already includes inline), and a later inline value must not
 *  undo that tightening. For every other field the documented precedence
 *  applies and inline (trusted, most specific) wins over the project. The
 *  reviewer resource knobs (timeouts, context budgets) are the strictest
 *  case: the project cannot set them at all, in either direction. */
const TRUST_BOUNDARY_KEYS = new Set([
  "confidenceThreshold",
  "systemOneConfidenceThreshold",
  "systemOneReasoningThreshold",
  "audit",
  "auditPath",
  "model",
  "escalationReviewer",
  "policy",
  "repositoryTrust",
  "actorProfiles",
  "enforcementMode",
  "riskPolicy",
  "escalationMode",
  "policyRules",
  "variant",
  "outputFormat",
  "retainReviewSessions",
  "timeoutMs",
  "reviewBudgetMs",
  "maxContextChars",
  "maxPartChars",
  "maxEnrichmentChars",
  "maxIntentChars",
  "transcriptMessages",
  "intentMessages",
  "historyMessages",
  "maxSessionDepth",
  "maxParentSessions",
  "askDecisions",
  "debug",
])

/** Reviewer resource knobs: how long a review may run and how much context
 *  (transcript, evidence, session chains) it may consume. These are NOT
 *  monotonic security fields: raising them means more conversation sent to
 *  the provider, more cost, and longer processing, so a repository may not
 *  move them in either direction. Only trusted global/inline config sets
 *  them; the project layer is restricted to genuinely monotonic hardening
 *  (deny/manual rules, allowed thresholds, repositoryTrust). */
const TRUSTED_ONLY_RESOURCE_KEYS = [
  "timeoutMs",
  "reviewBudgetMs",
  "maxContextChars",
  "maxPartChars",
  "maxEnrichmentChars",
  "maxIntentChars",
  "transcriptMessages",
  "intentMessages",
  "historyMessages",
  "maxSessionDepth",
  "maxParentSessions",
] as const

/** Load and merge config from the shared, harness, inline and project sources.
 *
 * Precedence (lowest to highest):
 *   1. builtin defaults
 *   2. shared global `~/.config/permission-reviewer/config.jsonc` (every harness)
 *   3. its `harnesses.<family>` section (same keys as the root)
 *   4. harness-owned global (the profile's `globalConfigPath`)
 *   5. inline options
 *   6. project layers: neutral `<dir>/.permission-reviewer.jsonc` (root, then
 *      its `harnesses.<family>` section), then the harness-owned project file.
 *
 * Layers 2-5 are trusted and replace each other key by key, except policyRules:
 * the shared rules (2-3) are prepended to the harness-owned ones (4 or 5), see
 * below. The project layers
 * cross a trust boundary where they can only TIGHTEN the trusted baseline (see
 * mergeWithTrustBoundary), and that hardening survives even when inline set
 * the same field. A trusted layer that exists but cannot be honored degrades
 * the config (automatic approval off) instead of silently falling back.
 *
 * When no shared, global or project files exist (the common case), the result
 * is byte-identical to calling `resolveConfig(inlineOptions)` directly. */
export function loadResolvedConfig(
  inlineOptions: Record<string, unknown> | undefined,
  directory?: string,
  inlineTrust: InlineOptionsTrust = "trusted",
  harness: HarnessProfile = OPENCODE_V1,
): ReviewerConfig {
  const family = harness.family
  const missing: ConfigLayer = { raw: {}, status: "missing" }
  const files = readLayerFiles(directory, harness)
  const sharedLayer = files.shared.layer
  const globalLayer = files.global.layer
  const neutralProjectLayer = files.neutralProject?.layer ?? missing
  const projectLayer = files.project?.layer ?? missing
  for (const layer of [sharedLayer, globalLayer, neutralProjectLayer, projectLayer]) {
    if (layer.warning !== undefined) console.warn(layer.warning)
  }

  // A TRUSTED layer that exists but cannot be honored may have lost the very
  // restrictions it was supposed to carry (deny rules, enforce mode, stricter
  // thresholds). That must degrade the config — automatic approval stays off
  // until the file is fixed — instead of quietly reactivating defaults.
  const degraded: string[] = []
  if (sharedLayer.status === "malformed") {
    degraded.push("shared config file is malformed and was ignored")
  } else if (sharedLayer.status === "read-error") {
    degraded.push("shared config file exists but could not be read")
  }
  const shared = splitHarnessSection(sharedLayer.raw, family)
  if (shared.error !== undefined) {
    // The section for this harness (or the container holding it) may carry
    // restrictions that are now lost: same fail-closed outcome as a bad file.
    degraded.push(`shared config ${shared.error} and was ignored`)
    console.warn(
      `permission-reviewer: shared config ${shared.error} and was ignored; automatic approval stays disabled until it is fixed`,
    )
  }
  if (sharedLayer.status === "ok") {
    validateTrustedLayer(shared.root, "shared config", degraded)
    if (shared.section !== undefined) {
      validateTrustedLayer(shared.section, `shared config harnesses.${family} section`, degraded)
    }
  }

  if (globalLayer.status === "malformed") {
    degraded.push("global config file is malformed and was ignored")
  } else if (globalLayer.status === "read-error") {
    degraded.push("global config file exists but could not be read")
  } else if (globalLayer.status === "ok") {
    validateTrustedLayer(globalLayer.raw, "global config", degraded)
  }
  // Per-harness sections only live in the shared and neutral files; the
  // harness-owned files already are per-harness.
  if (hasKey(globalLayer.raw, "harnesses")) {
    console.warn(
      "permission-reviewer: `harnesses` is only read from the shared config; the section in the harness global config was ignored",
    )
  }
  const globalRaw = withoutHarnesses(globalLayer.raw)
  const inline = inlineOptions === undefined ? undefined : withoutHarnesses(inlineOptions)

  const invalidInlineRules =
    inlineTrust === "trusted" ? countInvalidPolicyRules(inline?.policyRules) : 0
  if (invalidInlineRules > 0) {
    degraded.push(
      `${invalidInlineRules} policy rule(s) from inline config were dropped by validation`,
    )
  }

  // Same visibility for trusted inline modes (no console.warn, matching the
  // inline policyRules treatment above). resolveConfig still clamps the value
  // to the safe default; this only records that the trusted input was lost.
  if (inlineTrust === "trusted" && inline !== undefined) {
    if (
      inline.escalationReviewer !== undefined &&
      !isValidEscalationReviewer(inline.escalationReviewer)
    ) {
      degraded.push("inline config escalationReviewer is invalid and was ignored")
    }
    const inlineEnforcement = inline.enforcementMode
    if (
      inlineEnforcement !== undefined &&
      inlineEnforcement !== "enforce" &&
      inlineEnforcement !== "observe"
    ) {
      degraded.push(
        `inline config enforcementMode ${JSON.stringify(inlineEnforcement)} is invalid and was ignored`,
      )
    }
    const inlineEscalation = inline.escalationMode
    if (
      inlineEscalation !== undefined &&
      inlineEscalation !== "manual" &&
      inlineEscalation !== "deny"
    ) {
      degraded.push(
        `inline config escalationMode ${JSON.stringify(inlineEscalation)} is invalid and was ignored`,
      )
    }
  }

  // Project layers are untrusted: a malformed `harnesses` there is ignored
  // with a warning and never degrades the config.
  const neutral = splitHarnessSection(neutralProjectLayer.raw, family)
  if (neutral.error !== undefined) {
    console.warn(`permission-reviewer: neutral project config ${neutral.error} and was ignored`)
  }
  if (hasKey(projectLayer.raw, "harnesses")) {
    console.warn(
      "permission-reviewer: `harnesses` is only read from the neutral project config; the section in the harness project config was ignored",
    )
  }
  const projectChunks: Array<{ raw: Record<string, unknown>; label: string; apply: boolean }> = [
    {
      raw: neutral.root,
      label: "neutral project config",
      apply: neutralProjectLayer.status === "ok",
    },
    {
      raw: neutral.section ?? {},
      label: `neutral project config harnesses.${family} section`,
      apply: neutral.section !== undefined,
    },
    // Always merged (even when missing), exactly as before the neutral layer existed.
    { raw: withoutHarnesses(projectLayer.raw), label: "project config", apply: true },
  ]

  // Dropped project rules are warned about but never degrade the config:
  // configDegraded describes trusted sources only, and project rules cannot
  // weaken trusted restrictions anyway.
  for (const chunk of projectChunks) {
    const invalidProjectRules = countInvalidPolicyRules(chunk.raw.policyRules)
    if (invalidProjectRules > 0) {
      console.warn(
        `permission-reviewer: ${invalidProjectRules} policy rule(s) in the ${chunk.label} are invalid and were dropped`,
      )
    }
  }

  // The trusted baseline is seeded with builtin defaults (so clamping always
  // has a floor) and includes inline, which participates as a trusted source
  // the project layer is clamped against.
  const trustedInline = inlineTrust === "trusted" ? (inline ?? {}) : {}
  const trusted: Record<string, unknown> = {
    ...DEFAULT_CONFIG,
    ...shared.root,
    ...(shared.section ?? {}),
    ...globalRaw,
    ...trustedInline,
  }
  // policyRules from the shared file (root, then its harness section) are
  // COMBINED with, not replaced by, the harness-owned rules: a deny/manual rule
  // written once "for every harness" must not vanish silently because the
  // harness global (or inline) also declares rules. The harness-owned value is
  // still chosen exactly as before (inline replaces the harness global key by
  // key), so without shared rules the result is unchanged. Order is
  // [shared root, shared section, harness-owned]; the policy engine resolves
  // matches most-restrictively (deny > manual > review > allow) regardless of
  // position, so a later allow can never override an earlier deny here any
  // more than it could inside a single list. A non-array value contributes no
  // rules (validateTrustedLayer already degraded the config for it).
  // riskPolicy keeps key-by-key replacement: it is one object of thresholds,
  // not a list of independent restrictions, so there is nothing to append.
  const sharedRuleLists = [shared.root, shared.section ?? {}]
    .map((layer) => layer.policyRules)
    .filter((rules): rules is unknown[] => Array.isArray(rules))
  if (sharedRuleLists.length > 0) {
    const ownRules = hasKey(trustedInline, "policyRules")
      ? trustedInline.policyRules
      : hasKey(globalRaw, "policyRules")
        ? globalRaw.policyRules
        : undefined
    trusted.policyRules = [...sharedRuleLists.flat(), ...(Array.isArray(ownRules) ? ownRules : [])]
  }
  // Each project chunk is clamped against everything below it, so a later
  // project chunk can only tighten further, never undo an earlier hardening.
  let merged = trusted
  for (const chunk of projectChunks) {
    if (chunk.apply) merged = mergeWithTrustBoundary(merged, chunk.raw)
  }
  if (inlineTrust !== "trusted") {
    // Unknown-origin options may only contribute boundary-controlled hardening.
    const restrictions = Object.fromEntries(
      Object.entries(inline ?? {}).filter(([key]) => TRUST_BOUNDARY_KEYS.has(key)),
    )
    merged = mergeWithTrustBoundary(merged, restrictions)
  }
  // Inline keeps documented precedence over the project layer for every
  // non-security field (the boundary's own keys are exempt: re-applying inline
  // there could undo project hardening clamped against it).
  const out: Record<string, unknown> = { ...merged }
  for (const [key, value] of Object.entries(inline ?? {})) {
    if (inlineTrust === "trusted" && !TRUST_BOUNDARY_KEYS.has(key)) out[key] = value
  }
  if (degraded.length > 0) out.configDegraded = degraded
  return resolveConfig(out)
}

/** Fail-closed validation of a trusted layer: a value that resolveConfig would
 *  silently drop or downgrade is recorded as degradation (and warned about).
 *  `label` names the source ("global config", "shared config", ...). */
function validateTrustedLayer(
  raw: Record<string, unknown>,
  label: string,
  degraded: string[],
): void {
  if (raw.escalationReviewer !== undefined && !isValidEscalationReviewer(raw.escalationReviewer)) {
    degraded.push(`${label} escalationReviewer is invalid and was ignored`)
    console.warn(
      `permission-reviewer: ${label} escalationReviewer is invalid and was ignored; automatic approval stays disabled until it is fixed`,
    )
  }
  const invalidRules = countInvalidPolicyRules(raw.policyRules)
  if (invalidRules > 0) {
    degraded.push(`${invalidRules} policy rule(s) from the ${label} were dropped by validation`)
    console.warn(
      `permission-reviewer: ${invalidRules} policy rule(s) in the ${label} are invalid and were dropped; automatic approval stays disabled until they are fixed`,
    )
  }
  // A mistyped mode silently falls back to the less restrictive default in
  // resolveConfig, so it gets the same fail-closed treatment as a dropped
  // rule: visible degradation instead of a quiet downgrade.
  const enforcement = raw.enforcementMode
  if (enforcement !== undefined && enforcement !== "enforce" && enforcement !== "observe") {
    degraded.push(
      `${label} enforcementMode ${JSON.stringify(enforcement)} is invalid and was ignored`,
    )
    console.warn(
      `permission-reviewer: ${label} enforcementMode ${JSON.stringify(enforcement)} is invalid and was ignored; automatic approval stays disabled until it is fixed`,
    )
  }
  const escalation = raw.escalationMode
  if (escalation !== undefined && escalation !== "manual" && escalation !== "deny") {
    degraded.push(
      `${label} escalationMode ${JSON.stringify(escalation)} is invalid and was ignored`,
    )
    console.warn(
      `permission-reviewer: ${label} escalationMode ${JSON.stringify(escalation)} is invalid and was ignored; automatic approval stays disabled until it is fixed`,
    )
  }
}

/** Copy of `raw` without the `harnesses` key (the same object when absent), so
 *  the container never reaches resolveConfig or the trust boundary. */
function withoutHarnesses(raw: Record<string, unknown>): Record<string, unknown> {
  if (!hasKey(raw, "harnesses")) return raw
  const copy = { ...raw }
  delete copy.harnesses
  return copy
}

/** Split a shared/neutral layer into its root keys and the section for
 *  `family`. Sections of other harnesses are ignored silently; a `harnesses`
 *  container or own section that is not an object is reported as `error`
 *  (dropped) so the caller decides between degrading and warning. */
function splitHarnessSection(
  raw: Record<string, unknown>,
  family: HarnessFamily,
): { root: Record<string, unknown>; section?: Record<string, unknown>; error?: string } {
  const root = withoutHarnesses(raw)
  if (!hasKey(raw, "harnesses")) return { root }
  const harnesses = raw.harnesses
  if (!isPlainObject(harnesses)) return { root, error: "`harnesses` is not an object" }
  if (!hasKey(harnesses, family)) return { root }
  const section = harnesses[family]
  if (!isPlainObject(section)) return { root, error: `\`harnesses.${family}\` is not an object` }
  // Sections do not nest.
  return { root, section: withoutHarnesses(section) }
}

/** Whether the key is present in the layer (a `null`/wrong-type value must be
 *  handled as a present-but-invalid override, never silently forwarded). */
function hasKey(object: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Merge the trusted baseline with the untrusted project layer. Project config
 *  can only TIGHTEN security-sensitive fields, never weaken them. A project
 *  value of the wrong type (including `null`) is dropped so it can never fall
 *  through to `resolveConfig`'s defaults and reset a trusted restriction. */
function mergeWithTrustBoundary(
  trusted: Record<string, unknown>,
  project: Record<string, unknown>,
): Record<string, unknown> {
  const clamped = { ...project }

  // configDegraded describes the state of TRUSTED sources; the project layer
  // has no say in it (injecting fake degradation would only tighten, but the
  // field must stay authoritative for the loader that computes it).
  delete clamped.configDegraded

  // Numeric floors: project config can raise but not lower them; non-numeric
  // values (including null) are ignored so they cannot reset a trusted floor.
  // Confidence floors guard the decision gate and are monotonic hardening:
  // a stricter threshold is always safer, so the project may add one.
  for (const key of [
    "confidenceThreshold",
    "systemOneConfidenceThreshold",
    "systemOneReasoningThreshold",
  ] as const) {
    if (hasKey(clamped, key)) {
      if (typeof clamped[key] !== "number" || !Number.isFinite(clamped[key])) {
        delete clamped[key]
      } else {
        const floor =
          typeof trusted[key] === "number"
            ? (trusted[key] as number)
            : (DEFAULT_CONFIG[key as keyof typeof DEFAULT_CONFIG] as number)
        if (clamped[key] < floor) clamped[key] = floor
      }
    }
  }

  // Reviewer resource knobs (timeouts and context budgets) are deleted
  // outright: they are not monotonic, so neither raising nor lowering them
  // from a repository is safe. Wrong-typed values are dropped with them.
  for (const key of TRUSTED_ONLY_RESOURCE_KEYS) {
    delete clamped[key]
  }

  // audit: project can enable but not disable.
  if (clamped.audit === false && trusted.audit !== false) {
    delete clamped.audit
  }

  // askDecisions: prior user answers are scoped-authorization evidence for
  // the reviewer. Only trusted layers may decide whether the reviewer sees
  // them; a repository can neither strip them nor inject them.
  delete clamped.askDecisions

  // auditPath: only trusted global/inline config may choose the audit
  // destination. A repository must never be able to redirect or silence the
  // audit trail by pointing it at /dev/null or a path it controls.
  delete clamped.auditPath

  // model and policy: the reviewer destination and the tenant policy text are
  // trusted decisions. A repository must not choose where code/context is sent
  // for review, nor rewrite the policy the reviewer enforces. The reasoning
  // variant, the decision output format, and review-session retention are the
  // same class of decision: a weaker variant, a looser output format, or
  // silenced retention must not be selectable from a repository.
  delete clamped.model
  delete clamped.escalationReviewer
  delete clamped.policy
  delete clamped.variant
  delete clamped.outputFormat
  delete clamped.retainReviewSessions
  delete clamped.debug

  // repositoryTrust: the project layer may only declare its own repository
  // untrusted; it cannot grant "trusted" or reset a trusted "untrusted".
  if (clamped.repositoryTrust !== "untrusted") {
    delete clamped.repositoryTrust
  }

  // actorProfiles: name→profile mappings are a trust delegation (which agent
  // gets which capability profile). Only trusted global/inline config may
  // grant them; otherwise a repository could promote its own agent to a
  // higher-privilege profile ("build" → "operator"). trustedProjects opt-in is
  // a future item; until then the project layer cannot define mappings at all.
  delete clamped.actorProfiles

  // enforcementMode: project cannot enable OR disable enforcement — only
  // global/inline can. A project "enforce" is deleted (can't enable), and a
  // project "observe" when the trusted baseline is "enforce" is also deleted
  // (can't downgrade from a global enforcement setting).
  if (clamped.enforcementMode !== undefined) {
    if (clamped.enforcementMode === "enforce" || trusted.enforcementMode === "enforce") {
      delete clamped.enforcementMode
    }
  }

  // riskPolicy: project can narrow allow cells and harden failure knobs, never
  // relax a trusted deny or widen an allow cell. A non-object value (including
  // null) is ignored entirely so it cannot wipe the trusted matrix.
  if (hasKey(clamped, "riskPolicy")) {
    if (isPlainObject(clamped.riskPolicy)) {
      const trustedPolicy = isPlainObject(trusted.riskPolicy)
        ? trusted.riskPolicy
        : (DEFAULT_RISK_POLICY as unknown as Record<string, unknown>)
      clamped.riskPolicy = clampRiskPolicy(clamped.riskPolicy, trustedPolicy)
    } else {
      delete clamped.riskPolicy
    }
  }

  // escalationMode: project can only harden manual → deny, never relax deny →
  // manual. Invalid values are dropped so they cannot override a trusted deny
  // through resolveConfig's "anything but deny → manual" fallback.
  if (clamped.escalationMode !== undefined) {
    if (clamped.escalationMode !== "manual" && clamped.escalationMode !== "deny") {
      delete clamped.escalationMode
    } else if (clamped.escalationMode === "manual" && trusted.escalationMode === "deny") {
      delete clamped.escalationMode
    }
  }

  // policyRules: the project layer ADDS rules (which can only tighten — its
  // allow rules are filtered by the engine), it never erases trusted
  // global/inline deny/manual rules. Combine instead of replace so a repo
  // cannot weaken policy by declaring an empty or narrower rule set. Project
  // rules are also re-tagged source:"project" so they cannot spoof
  // source:"inline" to bypass the project-allow filter.
  if (Array.isArray(clamped.policyRules)) {
    const projectRules = (clamped.policyRules as Array<Record<string, unknown>>).map((rule) => ({
      ...rule,
      source: "project" as PolicyRule["source"],
    }))
    const trustedRules = Array.isArray(trusted.policyRules) ? trusted.policyRules : []
    clamped.policyRules = [...trustedRules, ...projectRules]
  } else if (Array.isArray(trusted.policyRules)) {
    // Project omitted policyRules entirely: preserve the trusted rules.
    clamped.policyRules = trusted.policyRules
  }

  return { ...trusted, ...clamped }
}

/** Ensure project riskPolicy can only tighten the trusted baseline. */
function clampRiskPolicy(
  project: Record<string, unknown>,
  trusted: Record<string, unknown>,
): Record<string, unknown> {
  const projectAllow =
    typeof project.allow === "object" && project.allow !== null
      ? (project.allow as Record<string, unknown>)
      : undefined
  const trustedAllow =
    typeof trusted.allow === "object" && trusted.allow !== null
      ? (trusted.allow as Record<string, unknown>)
      : {}
  const clampedAllow: Record<string, unknown> = {}
  for (const risk of ["low", "medium", "high", "critical"] as const) {
    const trustedCell = Array.isArray(trustedAllow[risk]) ? (trustedAllow[risk] as unknown[]) : []
    if (projectAllow === undefined) {
      // Project omitted allow entirely: keep the trusted cells.
      clampedAllow[risk] = trustedCell
      continue
    }
    const projectCell = Array.isArray(projectAllow[risk]) ? (projectAllow[risk] as unknown[]) : []
    // Intersection: project can only remove, never add. Missing project cell →
    // empty intersection (most restrictive) when the project provided an allow
    // object at all.
    clampedAllow[risk] = trustedCell.filter((auth) => projectCell.includes(auth))
  }

  // Start from trusted so partial project objects cannot wipe failure knobs.
  const out: Record<string, unknown> = {
    ...trusted,
    allow: clampedAllow,
  }

  // Failure knobs: project may harden manual → deny only.
  if (project.onInvalidDecision === "deny" || trusted.onInvalidDecision === "deny") {
    out.onInvalidDecision = "deny"
  } else if (project.onInvalidDecision === "manual" || project.onInvalidDecision === undefined) {
    out.onInvalidDecision = trusted.onInvalidDecision ?? "manual"
  }

  if (project.onReviewerFailure === "deny" || trusted.onReviewerFailure === "deny") {
    out.onReviewerFailure = "deny"
  } else if (project.onReviewerFailure === "manual" || project.onReviewerFailure === undefined) {
    out.onReviewerFailure = trusted.onReviewerFailure ?? "manual"
  }

  // minimumConfidence: project can raise but not lower.
  const trustedMin =
    typeof trusted.minimumConfidence === "number" && Number.isFinite(trusted.minimumConfidence)
      ? trusted.minimumConfidence
      : DEFAULT_RISK_POLICY.minimumConfidence
  if (typeof project.minimumConfidence === "number" && Number.isFinite(project.minimumConfidence)) {
    out.minimumConfidence = Math.max(trustedMin, project.minimumConfidence)
  } else {
    out.minimumConfidence = trustedMin
  }

  return out
}
