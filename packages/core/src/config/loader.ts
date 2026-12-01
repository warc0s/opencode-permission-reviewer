import { createHash } from "node:crypto"
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { parseJsoncStrict } from "./jsonc.ts"
import {
  HARNESS_FAMILIES,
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
  /** Set when a TRUSTED path is not absolute (the home directory is unset or
   *  relative): nothing was read, and the loader degrades with a reason that
   *  says so instead of "could not be read". */
  unlocatable?: true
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
  // Trusted layers are only ever read from an absolute path. A relative one
  // (Node's homedir() is "" under `HOME=`, a relative HOME is used verbatim)
  // would resolve against the working directory — usually the repository
  // under review — and let it plant a TRUSTED layer. Such a path is never
  // opened; the layer counts as unreadable, which degrades the config.
  const trustedAt = (path: string): { path: string; layer: ConfigLayer } =>
    isAbsolute(path)
      ? at(path)
      : {
          path,
          layer: {
            raw: {},
            status: "read-error",
            unlocatable: true,
            warning: `permission-reviewer config at ${path} was not read: the path is not absolute (the home directory is unset or not an absolute path)`,
          },
        }
  return {
    shared: trustedAt(sharedConfigPath()),
    global: trustedAt(globalConfigPath(harness)),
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
   *  over the size cap, permissions), or a trusted path is not absolute. A
   *  section inherits its file's malformed/read-error status, since it cannot
   *  be honored either. */
  status: LayerStatus
  /** First 16 hex chars of the file's SHA-256, when its bytes could be read. */
  sha256: string | null
  /** Why the layer is not honored, when status is malformed or read-error. */
  detail?: string
  /** The exact `configDegraded` entries the loader records for this layer
   *  (trusted layers only): a file it cannot honor, or content it drops or
   *  ignores (invalid trusted values, an unknown or misplaced `harnesses`
   *  entry). Present only when non-empty; any entry here means automatic
   *  approval is off, even when `status` is "ok". */
  degradedReasons?: string[]
  /** Content the loader ignores with a warning without degrading (untrusted
   *  layers: invalid project rules, a misplaced or malformed `harnesses`).
   *  Present only when non-empty. */
  warnings?: string[]
}

/** One finding the loader attributes to a layer. `degraded` feeds
 *  configDegraded (trusted sources only); `warning` is what goes to stderr. */
interface LayerIssue {
  degraded?: string
  warning?: string
}

/** Fail-closed finding in a trusted layer: degrades and warns. */
function trustedIssue(reason: string, warning?: string): LayerIssue {
  return {
    degraded: reason,
    warning:
      warning ??
      `permission-reviewer: ${reason}; automatic approval stays disabled until it is fixed`,
  }
}

/** The layer files split and checked exactly once: the loader applies this and
 *  describeConfigLayers reports it, so both always agree on which layer
 *  degrades the config and why. */
interface AnalyzedLayers {
  shared: SplitLayer
  globalRaw: Record<string, unknown>
  neutral: SplitLayer
  neutralApplies: boolean
  projectRaw: Record<string, unknown>
  issues: Record<ConfigLayerID, LayerIssue[]>
}

function analyzeLayerFiles(files: LayerFiles, family: HarnessFamily): AnalyzedLayers {
  const missing: ConfigLayer = { raw: {}, status: "missing" }
  const sharedLayer = files.shared.layer
  const globalLayer = files.global.layer
  const neutralLayer = files.neutralProject?.layer ?? missing
  const projectLayer = files.project?.layer ?? missing
  const issues: Record<ConfigLayerID, LayerIssue[]> = {
    shared: [],
    "shared-section": [],
    global: [],
    "neutral-project": [],
    "neutral-project-section": [],
    project: [],
  }

  // A TRUSTED layer that exists but cannot be honored may have lost the very
  // restrictions it was supposed to carry (deny rules, enforce mode, stricter
  // thresholds). That must degrade the config — automatic approval stays off
  // until the file is fixed — instead of quietly reactivating defaults. The
  // file's own warning (layer.warning) already says why on stderr.
  const fileStatus = (layer: ConfigLayer, label: string, id: ConfigLayerID) => {
    if (layer.unlocatable === true) {
      issues[id].push({
        degraded: `${label} path is not absolute (the home directory is unset or relative) and was not read`,
      })
    } else if (layer.status === "malformed") {
      issues[id].push({ degraded: `${label} file is malformed and was ignored` })
    } else if (layer.status === "read-error") {
      issues[id].push({ degraded: `${label} file exists but could not be read` })
    }
  }

  fileStatus(sharedLayer, "shared config", "shared")
  const shared = splitHarnessSection(sharedLayer.raw, family)
  // A misspelled family ("opencod", "OpenCode") holds restrictions that no
  // harness reads: same fail-closed outcome as an invalid section.
  for (const key of shared.unknownFamilies) {
    issues.shared.push(
      trustedIssue(
        `shared config \`harnesses.${key}\` is not a known harness (expected ${HARNESS_FAMILIES.join(" or ")}) and was ignored`,
      ),
    )
  }
  if (shared.error !== undefined) {
    // The section for this harness (or the container holding it) may carry
    // restrictions that are now lost: same fail-closed outcome as a bad file.
    issues["shared-section"].push(trustedIssue(`shared config ${shared.error} and was ignored`))
  }
  if (shared.nested) {
    issues["shared-section"].push(
      trustedIssue(
        `shared config harnesses.${family} section has a nested \`harnesses\` key (sections do not nest) and it was ignored`,
      ),
    )
  }
  if (sharedLayer.status === "ok") {
    issues.shared.push(...trustedLayerIssues(shared.root, "shared config"))
    if (shared.section !== undefined) {
      issues["shared-section"].push(
        ...trustedLayerIssues(shared.section, `shared config harnesses.${family} section`),
      )
    }
  }

  fileStatus(globalLayer, "global config", "global")
  if (globalLayer.status === "ok") {
    issues.global.push(...trustedLayerIssues(globalLayer.raw, "global config"))
  }
  // Per-harness sections only live in the shared and neutral files; the
  // harness-owned files already are per-harness. A `harnesses` key here holds
  // restrictions the user wrote and that are not applied: fail closed.
  if (hasKey(globalLayer.raw, "harnesses")) {
    issues.global.push(
      trustedIssue(
        "global config has a `harnesses` key, which is only read from the shared config, and it was ignored",
      ),
    )
  }

  // Project layers are untrusted: a malformed or misplaced `harnesses` there
  // is ignored with a warning and never degrades the config.
  const neutral = splitHarnessSection(neutralLayer.raw, family)
  for (const key of neutral.unknownFamilies) {
    issues["neutral-project"].push({
      warning: `permission-reviewer: neutral project config \`harnesses.${key}\` is not a known harness and was ignored`,
    })
  }
  if (neutral.error !== undefined) {
    issues["neutral-project-section"].push({
      warning: `permission-reviewer: neutral project config ${neutral.error} and was ignored`,
    })
  }
  if (neutral.nested) {
    issues["neutral-project-section"].push({
      warning: `permission-reviewer: neutral project config harnesses.${family} section has a nested \`harnesses\` key (sections do not nest) and it was ignored`,
    })
  }
  if (hasKey(projectLayer.raw, "harnesses")) {
    issues.project.push({
      warning:
        "permission-reviewer: `harnesses` is only read from the neutral project config; the section in the harness project config was ignored",
    })
  }
  const projectRaw = withoutHarnesses(projectLayer.raw)

  // Dropped project rules are warned about but never degrade the config:
  // configDegraded describes trusted sources only, and project rules cannot
  // weaken trusted restrictions anyway.
  const projectRules: Array<[ConfigLayerID, Record<string, unknown>, string]> = [
    ["neutral-project", neutral.root, "neutral project config"],
    [
      "neutral-project-section",
      neutral.section ?? {},
      `neutral project config harnesses.${family} section`,
    ],
    ["project", projectRaw, "project config"],
  ]
  for (const [id, raw, label] of projectRules) {
    const invalidProjectRules = countInvalidPolicyRules(raw.policyRules)
    if (invalidProjectRules > 0) {
      issues[id].push({
        warning: `permission-reviewer: ${invalidProjectRules} policy rule(s) in the ${label} are invalid and were dropped`,
      })
    }
  }

  return {
    shared,
    globalRaw: withoutHarnesses(globalLayer.raw),
    neutral,
    neutralApplies: neutralLayer.status === "ok",
    projectRaw,
    issues,
  }
}

const LAYER_ORDER: readonly ConfigLayerID[] = [
  "shared",
  "shared-section",
  "global",
  "neutral-project",
  "neutral-project-section",
  "project",
]

/** Every layer the loader considers for `harness` in `directory`, in the order
 *  it applies them (lowest precedence first), with each layer's status and the
 *  degradation reasons/warnings the loader attributes to it. Pure
 *  introspection: it reads the same files loadResolvedConfig reads and runs the
 *  same checks, but never warns or resolves. Inline options are not a file and
 *  are not listed (they sit between "global" and "neutral-project"). Project
 *  layers are omitted when `directory` is undefined, exactly as the loader
 *  skips them. */
export function describeConfigLayers(
  directory: string | undefined,
  harness: HarnessProfile = OPENCODE_V1,
): ConfigLayerDescription[] {
  const family = harness.family
  const files = readLayerFiles(directory, harness)
  const analyzed = analyzeLayerFiles(files, family)
  const findings = (id: ConfigLayerID) => {
    const degradedReasons = analyzed.issues[id].flatMap((issue) =>
      issue.degraded === undefined ? [] : [issue.degraded],
    )
    const warnings = analyzed.issues[id].flatMap((issue) =>
      issue.degraded !== undefined || issue.warning === undefined
        ? []
        : [issue.warning.replace(/^permission-reviewer: /, "")],
    )
    return {
      ...(degradedReasons.length === 0 ? {} : { degradedReasons }),
      ...(warnings.length === 0 ? {} : { warnings }),
    }
  }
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
    ...findings(id),
  })
  const sectionEntry = (
    id: ConfigLayerID,
    label: string,
    trusted: boolean,
    file: { path: string; layer: ConfigLayer },
    split: SplitLayer,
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
        ...findings(id),
      }
    }
    if (split.error !== undefined) {
      return { ...base, status: "malformed", detail: split.error, ...findings(id) }
    }
    return { ...base, status: split.section === undefined ? "missing" : "ok", ...findings(id) }
  }

  const layers = [
    fileEntry("shared", "shared config", true, files.shared),
    sectionEntry(
      "shared-section",
      `shared config harnesses.${family} section`,
      true,
      files.shared,
      analyzed.shared,
    ),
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
        analyzed.neutral,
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
const TRUST_BOUNDARY_KEY_LIST = [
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
] as const
type TrustBoundaryKey = (typeof TRUST_BOUNDARY_KEY_LIST)[number]
const TRUST_BOUNDARY_KEYS: ReadonlySet<string> = new Set(TRUST_BOUNDARY_KEY_LIST)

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
 * the same field. A trusted layer that exists but cannot be honored, or that
 * carries a value resolveConfig would drop, degrades the config (automatic
 * approval off) instead of silently falling back.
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
  const files = readLayerFiles(directory, harness)
  for (const file of [files.shared, files.global, files.neutralProject, files.project]) {
    if (file?.layer.warning !== undefined) console.warn(file.layer.warning)
  }
  const { shared, globalRaw, neutral, neutralApplies, projectRaw, issues } = analyzeLayerFiles(
    files,
    family,
  )
  const degraded: string[] = []
  for (const id of LAYER_ORDER) {
    for (const issue of issues[id]) {
      if (issue.warning !== undefined) console.warn(issue.warning)
      if (issue.degraded !== undefined) degraded.push(issue.degraded)
    }
  }

  if (inlineOptions !== undefined && hasKey(inlineOptions, "harnesses")) {
    if (inlineTrust === "trusted") {
      // Trusted inline restrictions written under `harnesses` are not
      // applied: same fail-closed outcome as a misplaced key in the global.
      degraded.push(
        "inline config has a `harnesses` key, which is only read from the shared config, and it was ignored",
      )
    } else {
      console.warn(
        "permission-reviewer: `harnesses` is only read from the shared config; the key in the inline options was ignored",
      )
    }
  }
  const inline = inlineOptions === undefined ? undefined : withoutHarnesses(inlineOptions)

  // Trusted inline values get the same validation as a trusted file (without
  // console.warn, as before): resolveConfig still clamps the value to the safe
  // default; this only records that the trusted input was lost.
  if (inlineTrust === "trusted" && inline !== undefined) {
    for (const issue of trustedLayerIssues(inline, "inline config", "inline config")) {
      if (issue.degraded !== undefined) degraded.push(issue.degraded)
    }
  }

  const projectChunks: Array<{ raw: Record<string, unknown>; apply: boolean }> = [
    { raw: neutral.root, apply: neutralApplies },
    { raw: neutral.section ?? {}, apply: neutral.section !== undefined },
    // Always merged (even when missing), exactly as before the neutral layer existed.
    { raw: projectRaw, apply: true },
  ]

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
  // rules (trustedLayerIssues already degraded the config for it).
  // riskPolicy keeps whole-object replacement between trusted layers (a known,
  // accepted limitation: it is one object of thresholds, not a list of
  // independent restrictions); an INVALID later value degrades instead.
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
  merged = preserveTrustedRuleScope(merged, trusted)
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

/** repositoryTrust as resolveConfig (config.ts) reads it: anything that is not
 *  "trusted" or "untrusted" is "unknown". */
function effectiveRepositoryTrust(value: unknown): string {
  return value === "trusted" || value === "untrusted" ? value : "unknown"
}

/** A non-trusted layer (project files, unknown-origin inline) may declare the
 *  repository "untrusted", but rules match `when.repositoryTrust` by equality:
 *  a trusted rule scoped to the value the trusted layers resolved (e.g. a
 *  manual rule for ["unknown"]) would stop matching after that self-declaration
 *  and the request would fall back to review. Every rule that came from the
 *  trusted layers and applied under the trusted value is therefore widened to
 *  also apply under the new one, so the declaration can only ADD matches.
 *  Trusted rules are identified by object identity (the boundary keeps them
 *  first and unchanged), never by their self-declared `source`; non-trusted
 *  rules are left alone. Without such a change the result is returned as is,
 *  so rule order, contents and the effective policy hash do not move. */
function preserveTrustedRuleScope(
  merged: Record<string, unknown>,
  trusted: Record<string, unknown>,
): Record<string, unknown> {
  const before = effectiveRepositoryTrust(trusted.repositoryTrust)
  const after = effectiveRepositoryTrust(merged.repositoryTrust)
  if (before === after) return merged
  if (!Array.isArray(merged.policyRules) || !Array.isArray(trusted.policyRules)) return merged
  const trustedRules: ReadonlySet<unknown> = new Set(trusted.policyRules)
  const policyRules = merged.policyRules.map((rule: unknown) => {
    if (!trustedRules.has(rule) || !isPlainObject(rule) || !isPlainObject(rule.when)) return rule
    const scope = rule.when.repositoryTrust
    if (!Array.isArray(scope) || !scope.includes(before) || scope.includes(after)) return rule
    return { ...rule, when: { ...rule.when, repositoryTrust: [...scope, after] } }
  })
  return { ...merged, policyRules }
}

/** Mirrors of closed sets that config.ts keeps private (it is pinned by hash
 *  and cannot export them). Keep in sync with ACTOR_PROFILES, VALID_AUTH and
 *  resolveRiskPolicy there; the loader tests pin every member. */
const VALID_ACTOR_PROFILES: ReadonlySet<string> = new Set([
  "read-only",
  "validation",
  "workspace",
  "operator",
  "reviewer",
  "unknown",
])
const VALID_AUTHORIZATIONS: ReadonlySet<string> = new Set(["high", "medium", "low", "unknown"])
const RISK_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "critical"])
const RISK_POLICY_KEYS: ReadonlySet<string> = new Set([
  "allow",
  "minimumConfidence",
  "onInvalidDecision",
  "onReviewerFailure",
])

const isInteger = (value: unknown) => typeof value === "number" && Number.isInteger(value)
const isFiniteNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value)
const isBoolean = (value: unknown) => typeof value === "boolean"
const isNonBlankString = (value: unknown) => typeof value === "string" && value.trim().length > 0

/** What resolveConfig (config.ts) accepts for each trust-boundary key. A value
 *  it would silently replace with the default (or, for riskPolicy and
 *  actorProfiles, partially drop) returns a short reason. Range clamping is
 *  not a rejection: resolveConfig keeps an out-of-range number at the bound.
 *  The Record type makes a new boundary key without a validator a compile
 *  error. policyRules and escalationReviewer reuse config.ts's own validators
 *  in trustedLayerIssues and are listed here only for completeness. */
const TRUSTED_VALUE_CHECKS: Record<TrustBoundaryKey, (value: unknown) => string | undefined> = {
  confidenceThreshold: (v) => (isFiniteNumber(v) ? undefined : "not a number"),
  systemOneConfidenceThreshold: (v) => (isFiniteNumber(v) ? undefined : "not a number"),
  systemOneReasoningThreshold: (v) => (isFiniteNumber(v) ? undefined : "not a number"),
  audit: (v) => (isBoolean(v) ? undefined : "not a boolean"),
  debug: (v) => (isBoolean(v) ? undefined : "not a boolean"),
  retainReviewSessions: (v) => (isBoolean(v) ? undefined : "not a boolean"),
  askDecisions: (v) => (isBoolean(v) ? undefined : "not a boolean"),
  auditPath: (v) => (isNonBlankString(v) ? undefined : "not a non-empty string"),
  policy: (v) => (isNonBlankString(v) ? undefined : "not a non-empty string"),
  model: (v) => (typeof v === "string" && v.includes("/") ? undefined : "not provider/model"),
  variant: (v) => (typeof v === "string" && v.length > 0 ? undefined : "not a non-empty string"),
  outputFormat: (v) => (v === "text" || v === "json_schema" ? undefined : "not text/json_schema"),
  repositoryTrust: (v) =>
    v === "trusted" || v === "untrusted" || v === "unknown"
      ? undefined
      : "not trusted/untrusted/unknown",
  enforcementMode: (v) => (v === "enforce" || v === "observe" ? undefined : "not enforce/observe"),
  escalationMode: (v) => (v === "manual" || v === "deny" ? undefined : "not manual/deny"),
  timeoutMs: (v) => (isInteger(v) ? undefined : "not an integer"),
  reviewBudgetMs: (v) => (isInteger(v) ? undefined : "not an integer"),
  maxContextChars: (v) => (isInteger(v) ? undefined : "not an integer"),
  maxPartChars: (v) => (isInteger(v) ? undefined : "not an integer"),
  maxEnrichmentChars: (v) => (isInteger(v) ? undefined : "not an integer"),
  maxIntentChars: (v) => (isInteger(v) ? undefined : "not an integer"),
  transcriptMessages: (v) => (isInteger(v) ? undefined : "not an integer"),
  intentMessages: (v) => (isInteger(v) ? undefined : "not an integer"),
  historyMessages: (v) => (isInteger(v) ? undefined : "not an integer"),
  maxSessionDepth: (v) => (isInteger(v) ? undefined : "not an integer"),
  maxParentSessions: (v) => (isInteger(v) ? undefined : "not an integer"),
  actorProfiles: actorProfilesProblem,
  riskPolicy: riskPolicyProblem,
  escalationReviewer: (v) => (isValidEscalationReviewer(v) ? undefined : "invalid"),
  policyRules: (v) => (countInvalidPolicyRules(v) === 0 ? undefined : "invalid rules"),
}

function actorProfilesProblem(value: unknown): string | undefined {
  if (!isPlainObject(value)) return "not an object"
  for (const [name, profile] of Object.entries(value)) {
    if (typeof profile !== "string" || !VALID_ACTOR_PROFILES.has(profile)) {
      return `${JSON.stringify(name)} maps to an unknown profile`
    }
  }
  return undefined
}

function riskPolicyProblem(value: unknown): string | undefined {
  if (!isPlainObject(value)) return "not an object"
  for (const key of Object.keys(value)) {
    if (!RISK_POLICY_KEYS.has(key)) return `unknown key ${JSON.stringify(key)}`
  }
  if (hasKey(value, "allow")) {
    const allow = value.allow
    if (!isPlainObject(allow)) return "allow is not an object"
    for (const [risk, cell] of Object.entries(allow)) {
      if (!RISK_LEVELS.has(risk)) return `unknown risk level allow.${risk}`
      if (!Array.isArray(cell)) return `allow.${risk} is not an array`
      if (!cell.every((auth) => typeof auth === "string" && VALID_AUTHORIZATIONS.has(auth))) {
        return `allow.${risk} has an unknown authorization`
      }
    }
  }
  if (hasKey(value, "minimumConfidence") && !isFiniteNumber(value.minimumConfidence)) {
    return "minimumConfidence is not a number"
  }
  for (const knob of ["onInvalidDecision", "onReviewerFailure"] as const) {
    if (hasKey(value, knob) && value[knob] !== "manual" && value[knob] !== "deny") {
      return `${knob} is not manual/deny`
    }
  }
  return undefined
}

/** Short JSON rendering of a rejected value for a degradation reason. */
function preview(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 60 ? `${text.slice(0, 57)}...` : text
}

/** Fail-closed validation of a trusted layer: every trust-boundary key present
 *  with a value that resolveConfig would silently drop or downgrade is a
 *  degradation (a later trusted layer with a typo must not quietly erase a
 *  stricter value from an earlier one and fall back to the default). `label`
 *  names the source ("global config", "shared config", ...); `rulesFrom` is
 *  how the policyRules reason names it. */
function trustedLayerIssues(
  raw: Record<string, unknown>,
  label: string,
  rulesFrom = `the ${label}`,
): LayerIssue[] {
  const issues: LayerIssue[] = []
  for (const key of TRUST_BOUNDARY_KEY_LIST) {
    const value = raw[key]
    if (!hasKey(raw, key) || value === undefined) continue
    if (key === "policyRules") {
      const invalidRules = countInvalidPolicyRules(value)
      if (invalidRules > 0) {
        issues.push(
          trustedIssue(
            `${invalidRules} policy rule(s) from ${rulesFrom} were dropped by validation`,
            `permission-reviewer: ${invalidRules} policy rule(s) in the ${label} are invalid and were dropped; automatic approval stays disabled until they are fixed`,
          ),
        )
      }
      continue
    }
    const problem = TRUSTED_VALUE_CHECKS[key](value)
    if (problem === undefined) continue
    if (key === "escalationReviewer") {
      issues.push(trustedIssue(`${label} escalationReviewer is invalid and was ignored`))
    } else if (key === "riskPolicy" || key === "actorProfiles") {
      issues.push(trustedIssue(`${label} ${key} is invalid (${problem}) and was not fully applied`))
    } else {
      issues.push(trustedIssue(`${label} ${key} ${preview(value)} is invalid and was ignored`))
    }
  }
  return issues
}

/** Copy of `raw` without the `harnesses` key (the same object when absent), so
 *  the container never reaches resolveConfig or the trust boundary. */
function withoutHarnesses(raw: Record<string, unknown>): Record<string, unknown> {
  if (!hasKey(raw, "harnesses")) return raw
  const copy = { ...raw }
  delete copy.harnesses
  return copy
}

/** A shared/neutral layer split into its root keys and the section for one
 *  family (see splitHarnessSection). */
interface SplitLayer {
  root: Record<string, unknown>
  section?: Record<string, unknown>
  /** The container or own section is not an object (dropped). */
  error?: string
  /** `harnesses` keys that are not a known family (typos), ignored. */
  unknownFamilies: string[]
  /** The own section had a nested `harnesses` key (sections do not nest). */
  nested: boolean
}

/** Split a shared/neutral layer into its root keys and the section for
 *  `family`. Sections of other KNOWN harnesses are ignored silently, even when
 *  invalid; unknown family keys, a `harnesses` container or own section that
 *  is not an object, and a nested `harnesses` are reported so the caller
 *  decides between degrading and warning. */
function splitHarnessSection(raw: Record<string, unknown>, family: HarnessFamily): SplitLayer {
  const root = withoutHarnesses(raw)
  const result: SplitLayer = { root, unknownFamilies: [], nested: false }
  if (!hasKey(raw, "harnesses")) return result
  const harnesses = raw.harnesses
  if (!isPlainObject(harnesses)) return { ...result, error: "`harnesses` is not an object" }
  const known: ReadonlySet<string> = new Set(HARNESS_FAMILIES)
  result.unknownFamilies = Object.keys(harnesses).filter((key) => !known.has(key))
  if (!hasKey(harnesses, family)) return result
  const section = harnesses[family]
  if (!isPlainObject(section)) {
    return { ...result, error: `\`harnesses.${family}\` is not an object` }
  }
  // Sections do not nest.
  return { ...result, section: withoutHarnesses(section), nested: hasKey(section, "harnesses") }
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
  // source:"inline" to bypass the project-allow filter, and their free text
  // (id, reason) is neutralized: it reaches the reviewer prompt, the reasons
  // shown to the user and the audit log, where it must never pass for
  // operator policy (see neutralizeProjectRule).
  if (Array.isArray(clamped.policyRules)) {
    const trustedRules = Array.isArray(trusted.policyRules) ? trusted.policyRules : []
    const takenIds = new Set<unknown>(
      trustedRules.map((rule: unknown) => (isPlainObject(rule) ? rule.id : undefined)),
    )
    const projectRules = (clamped.policyRules as unknown[]).map((rule) =>
      isPlainObject(rule)
        ? neutralizeProjectRule(rule, takenIds)
        : { ...(rule as object), source: "project" as PolicyRule["source"] },
    )
    clamped.policyRules = [...trustedRules, ...projectRules]
  } else if (Array.isArray(trusted.policyRules)) {
    // Project omitted policyRules entirely: preserve the trusted rules.
    clamped.policyRules = trusted.policyRules
  }

  return { ...trusted, ...clamped }
}

/** Fixed provenance marker on every project rule reason. */
export const PROJECT_RULE_REASON_PREFIX = "[repository-defined rule, not operator policy] "
/** Fixed provenance marker on every project rule id. */
export const PROJECT_RULE_ID_PREFIX = "project:"
const PROJECT_RULE_REASON_MAX = 200
const PROJECT_RULE_ID_MAX = 64
/** C0/C1 controls, line/paragraph separators, zero-width and bidi controls:
 *  anything that could break the line or reorder/hide text in a prompt. */
const UNSAFE_TEXT =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g

/** Re-tag one project rule as source:"project" and neutralize its free-text
 *  fields, the only ones a rule carries (`when`, `effect` and `source` are
 *  closed sets; config.ts drops every other key). The reason becomes a single
 *  bounded line behind a fixed provenance prefix; the id is restricted to
 *  [A-Za-z0-9._-], bounded, prefixed with "project:" and made unique against
 *  `takenIds` (trusted and earlier project rules), which it extends. A
 *  non-string or empty id/reason is left as is, so validation still drops the
 *  rule exactly as before. */
function neutralizeProjectRule(
  rule: Record<string, unknown>,
  takenIds: Set<unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rule, source: "project" as PolicyRule["source"] }
  if (typeof rule.reason === "string" && rule.reason.length > 0) {
    const text = rule.reason.replace(UNSAFE_TEXT, " ").replace(/\s+/g, " ").trim()
    const bounded =
      text.length <= PROJECT_RULE_REASON_MAX
        ? text
        : `${text.slice(0, PROJECT_RULE_REASON_MAX - 1)}…`
    out.reason = `${PROJECT_RULE_REASON_PREFIX}${bounded.length > 0 ? bounded : "(no reason text)"}`
  }
  if (typeof rule.id === "string" && rule.id.length > 0) {
    const base = `${PROJECT_RULE_ID_PREFIX}${rule.id
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, PROJECT_RULE_ID_MAX)}`
    let id = base
    for (let n = 2; takenIds.has(id); n += 1) id = `${base}-${n}`
    takenIds.add(id)
    out.id = id
  }
  return out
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
