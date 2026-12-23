import type {
  ActorProfile,
  CapabilityActionClass,
  EscalationMode,
  PolicyCondition,
  PolicyRule,
  RiskPolicy,
  RepositoryTrust,
  ReviewerConfig,
  EscalationReviewerConfig,
  SystemOneProviderConfig,
  UserAuthorization,
} from "./types.ts"

/** Default risk×authorization matrix. Reproduces exactly the previous
 *  hard-coded gate: critical never auto-allows; high needs at least medium auth;
 *  medium needs at least low auth; low allows any auth including unknown. */
export const DEFAULT_RISK_POLICY: RiskPolicy = {
  allow: {
    low: ["high", "medium", "low", "unknown"],
    medium: ["high", "medium", "low"],
    high: ["high", "medium"],
    critical: [],
  },
  minimumConfidence: 0.7,
  onInvalidDecision: "manual",
  onReviewerFailure: "manual",
}

export const DEFAULT_CONFIG: ReviewerConfig = {
  model: "openai/gpt-6-luna",
  variant: "medium",
  outputFormat: "json_schema",
  timeoutMs: 120_000,
  maxContextChars: 32_000,
  maxPartChars: 8_000,
  maxEnrichmentChars: 24_000,
  maxIntentChars: 8_000,
  transcriptMessages: 12,
  intentMessages: 8,
  historyMessages: 200,
  confidenceThreshold: 0.7,
  systemOneConfidenceThreshold: 0.4,
  systemOneReasoningThreshold: 0.38,
  systemOneSupportingConfidenceThreshold: 0.3,
  systemOneScopeAlignmentThreshold: 0.5,
  systemOneIncompleteEvidenceConfidenceThreshold: 0.7,
  retainReviewSessions: false,
  audit: true,
  debug: false,
  enforcementMode: "observe",
  reviewScope: "ask",
  escalationMode: "manual",
  maxSessionDepth: 8,
  maxParentSessions: 8,
  actorProfiles: {},
  riskPolicy: DEFAULT_RISK_POLICY,
  repositoryTrust: "unknown",
  policyRules: [],
  askDecisions: true,
}

/** Total deadline for a review, shared by the server and TUI watchdog. */
export function reviewBudgetMs(config: ReviewerConfig): number {
  return config.reviewBudgetMs ?? config.timeoutMs * 2 + 60_000
}

/** Built-in System One providers: the environment variable each reads its key
 *  from. Providers absent from this map are not recognized as built-in System
 *  One routes and must configure `systemOneProvider`. */
export const SYSTEM_ONE_BUILTIN_KEY_ENV: Readonly<Record<string, string>> = {
  opencode: "OPENCODE_API_KEY",
  "typesafe-ai": "TYPESAFE_API_KEY",
  commandcode: "CMD_API_KEY",
  "liquid-ai": "LIQUID_API_KEY",
  baseten: "BASETEN_API_KEY",
}

/** Built-in System One providers: their fixed API roots. `typesafe-ai` is
 *  omitted because the SDK default (and `TYPESAFE_BASE_URL`) applies. */
export const SYSTEM_ONE_BUILTIN_BASE_URL: Readonly<Record<string, string>> = {
  opencode: "https://opencode.ai/zen",
  commandcode: "https://api.commandcode.ai/provider",
  "liquid-ai": "https://api.liquid.ai/decisions",
  baseten: "https://inference.baseten.co",
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

/** Normalize a System One base URL to an origin+path root. Rejects credentials,
 *  query strings, fragments, and non-HTTPS URLs (loopback HTTP is allowed for
 *  local servers; `allowInsecureHTTP` opts in to plain HTTP on a trusted
 *  non-loopback host). Strips a trailing `/v1/systemone`, then `/v1`, then
 *  slashes so an operator may paste the full endpoint. Returns `undefined` when
 *  invalid. */
export function normalizeSystemOneBaseURL(
  raw: string,
  allowInsecureHTTP = false,
): string | undefined {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  if (url.username.length > 0 || url.password.length > 0) return undefined
  if (url.search.length > 0 || url.hash.length > 0) return undefined
  if (url.protocol !== "https:") {
    if (url.protocol !== "http:" || (!allowInsecureHTTP && !LOOPBACK_HOSTS.has(url.hostname)))
      return undefined
  }
  let path = url.pathname.replace(/\/+$/, "")
  if (path.endsWith("/v1/systemone")) path = path.slice(0, -"/v1/systemone".length)
  if (path.endsWith("/v1")) path = path.slice(0, -"/v1".length)
  path = path.replace(/\/+$/, "")
  return url.origin + path
}

/** Validate a `systemOneProvider` value against the reviewer model. Returns an
 *  error message when invalid, `undefined` when absent or valid. */
export function systemOneProviderIssue(value: unknown, model: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "systemOneProvider must be an object"
  }
  const source = value as Record<string, unknown>
  const known = new Set(["providerID", "modelIDs", "baseURL", "apiKeyEnv", "allowInsecureHTTP"])
  for (const key of Object.keys(source)) {
    if (!known.has(key)) return `systemOneProvider has unknown key "${key}"`
  }
  if (source.allowInsecureHTTP !== undefined && typeof source.allowInsecureHTTP !== "boolean") {
    return "systemOneProvider.allowInsecureHTTP must be a boolean"
  }
  const providerID = source.providerID
  if (typeof providerID !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(providerID)) {
    return "systemOneProvider.providerID must be a provider id (letters, digits, '.', '_', '-')"
  }
  if (providerID.includes("/")) return "systemOneProvider.providerID must not contain '/'"
  let modelProvider: string
  let modelID: string
  try {
    ;({ providerID: modelProvider, modelID } = splitModel(model))
  } catch {
    return `reviewer model "${model}" is invalid`
  }
  if (providerID !== modelProvider) {
    return `systemOneProvider.providerID "${providerID}" does not match the reviewer model provider "${modelProvider}"`
  }
  if (source.modelIDs !== undefined) {
    if (
      !Array.isArray(source.modelIDs) ||
      source.modelIDs.length === 0 ||
      !source.modelIDs.every((id) => typeof id === "string" && id.length > 0)
    ) {
      return "systemOneProvider.modelIDs must be a non-empty array of model IDs"
    }
    if (!source.modelIDs.includes(modelID)) {
      return `systemOneProvider.modelIDs must include the reviewer model "${modelID}"`
    }
  }
  if (source.baseURL !== undefined) {
    if (
      typeof source.baseURL !== "string" ||
      normalizeSystemOneBaseURL(source.baseURL, source.allowInsecureHTTP === true) === undefined
    ) {
      if (
        typeof source.baseURL === "string" &&
        normalizeSystemOneBaseURL(source.baseURL, true) !== undefined
      )
        return "systemOneProvider.baseURL uses plain HTTP on a non-loopback host; use HTTPS, or set systemOneProvider.allowInsecureHTTP to true on a network you trust"
      return "systemOneProvider.baseURL must be a valid HTTPS (or loopback HTTP) URL without credentials, query, or fragment"
    }
  }
  if (source.apiKeyEnv !== undefined) {
    if (
      typeof source.apiKeyEnv !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(source.apiKeyEnv)
    ) {
      return "systemOneProvider.apiKeyEnv must name an environment variable"
    }
    for (const [builtinProvider, env] of Object.entries(SYSTEM_ONE_BUILTIN_KEY_ENV)) {
      if (builtinProvider !== providerID && env === source.apiKeyEnv) {
        return `systemOneProvider.apiKeyEnv "${source.apiKeyEnv}" names another built-in provider's key`
      }
    }
  }
  return undefined
}

/** Normalize a validated `systemOneProvider` value, or `undefined` when absent
 *  or invalid. */
export function resolveSystemOneProvider(
  value: unknown,
  model: string,
): SystemOneProviderConfig | undefined {
  if (value === undefined || systemOneProviderIssue(value, model) !== undefined) return undefined
  const source = value as Record<string, unknown>
  const providerID = source.providerID as string
  const allowInsecureHTTP = source.allowInsecureHTTP === true
  const modelIDs = Array.isArray(source.modelIDs)
    ? [...new Set(source.modelIDs as string[])]
    : undefined
  const baseURL =
    typeof source.baseURL === "string"
      ? normalizeSystemOneBaseURL(source.baseURL, allowInsecureHTTP)
      : undefined
  const apiKeyEnv = typeof source.apiKeyEnv === "string" ? source.apiKeyEnv : undefined
  return {
    providerID,
    ...(modelIDs === undefined ? {} : { modelIDs }),
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(allowInsecureHTTP ? { allowInsecureHTTP: true } : {}),
  }
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

const ACTOR_PROFILES: ReadonlySet<ActorProfile> = new Set([
  "read-only",
  "validation",
  "workspace",
  "operator",
  "reviewer",
  "unknown",
])

/** Every action class the capability analyzer can produce. The `satisfies`
 *  clause keeps this list in sync with the union type: adding a member to
 *  `CapabilityActionClass` without listing it here is a compile error. */
const ACTION_CLASS_MEMBERS = {
  "read-only": true,
  "workspace-write": true,
  "temporary-write": true,
  "external-write": true,
  destruction: true,
  "code-execution": true,
  "package-management": true,
  "git-mutation": true,
  network: true,
  "remote-operation": true,
  "service-management": true,
  persistence: true,
  "privilege-escalation": true,
  unknown: true,
} satisfies Record<CapabilityActionClass, true>

const VALID_ACTION_CLASS: ReadonlySet<string> = new Set(Object.keys(ACTION_CLASS_MEMBERS))

const VALID_REPOSITORY_TRUST: ReadonlySet<string> = new Set(["trusted", "untrusted", "unknown"])

/** Parse a trusted name→profile mapping. Invalid entries are dropped. */
function resolveActorProfiles(value: unknown): Record<string, ActorProfile> {
  if (typeof value !== "object" || value === null) return {}
  const out: Record<string, ActorProfile> = {}
  for (const [name, profile] of Object.entries(value as Record<string, unknown>)) {
    if (typeof profile === "string" && ACTOR_PROFILES.has(profile as ActorProfile)) {
      out[name] = profile as ActorProfile
    }
  }
  return out
}

const VALID_AUTH = new Set(["high", "medium", "low", "unknown"])

/** Parse a risk×authorization matrix. Invalid or partial entries fall back to
 *  the conservative default. Failure-mode knobs only accept the stricter
 *  `"deny"` override; anything else keeps the default `"manual"`. */
function resolveRiskPolicy(value: unknown): RiskPolicy {
  if (typeof value !== "object" || value === null)
    return { ...DEFAULT_RISK_POLICY, allow: { ...DEFAULT_RISK_POLICY.allow } }
  const src = value as Record<string, unknown>
  const allowSrc = typeof src.allow === "object" && src.allow !== null ? src.allow : {}
  const merged: RiskPolicy = {
    allow: { ...DEFAULT_RISK_POLICY.allow },
    minimumConfidence: DEFAULT_RISK_POLICY.minimumConfidence,
    // Prefer an explicit deny from either the field or a pre-clamped trusted
    // baseline (loader may have already hardened the knob).
    onInvalidDecision:
      src.onInvalidDecision === "deny" ? "deny" : DEFAULT_RISK_POLICY.onInvalidDecision,
    onReviewerFailure:
      src.onReviewerFailure === "deny" ? "deny" : DEFAULT_RISK_POLICY.onReviewerFailure,
  }
  for (const risk of ["low", "medium", "high", "critical"] as const) {
    const cell = (allowSrc as Record<string, unknown>)[risk]
    if (!Array.isArray(cell)) continue
    const auths = cell.filter(
      (a) => typeof a === "string" && VALID_AUTH.has(a),
    ) as UserAuthorization[]
    merged.allow[risk] = auths
  }
  if (typeof src.minimumConfidence === "number" && Number.isFinite(src.minimumConfidence)) {
    merged.minimumConfidence = Math.min(1, Math.max(0.5, src.minimumConfidence))
  }
  return merged
}

function resolveEscalationMode(value: unknown): EscalationMode {
  return value === "deny" ? "deny" : "manual"
}

function resolveRepositoryTrust(value: unknown): RepositoryTrust {
  if (value === "trusted") return "trusted"
  if (value === "untrusted") return "untrusted"
  return "unknown"
}

const VALID_EFFECTS = new Set(["review", "manual", "deny", "allow"])
const VALID_SOURCES = new Set(["builtin", "global", "project", "inline"])

/** Parse one declarative policy rule. Malformed entries return null so the
 *  caller decides whether dropping them is safe (untrusted layer) or must
 *  degrade the config (trusted layer — a dropped restriction may be the whole
 *  point of the rule). A missing `when` is a valid universal rule. */
function parsePolicyRule(raw: unknown): PolicyRule | null {
  if (typeof raw !== "object" || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== "string" || r.id.length === 0) return null
  if (typeof r.source !== "string" || !VALID_SOURCES.has(r.source)) return null
  if (typeof r.effect !== "string" || !VALID_EFFECTS.has(r.effect)) return null
  if (typeof r.reason !== "string" || r.reason.length === 0) return null
  if (r.when !== undefined) {
    if (typeof r.when !== "object" || r.when === null) return null
    const when = validateCondition(r.when as Record<string, unknown>)
    if (when === null) return null
    return {
      id: r.id,
      source: r.source as PolicyRule["source"],
      when,
      effect: r.effect as PolicyRule["effect"],
      reason: r.reason,
    }
  }
  // No `when` at all: a universal rule. `{ always: true }` is the explicit
  // spelling of the same thing for admins who prefer it.
  return {
    id: r.id,
    source: r.source as PolicyRule["source"],
    effect: r.effect as PolicyRule["effect"],
    reason: r.reason,
  }
}

/** Parse declarative policy rules. Malformed entries are dropped. */
function resolvePolicyRules(value: unknown): PolicyRule[] {
  if (!Array.isArray(value)) return []
  const out: PolicyRule[] = []
  for (const raw of value) {
    const rule = parsePolicyRule(raw)
    if (rule !== null) out.push(rule)
  }
  return out
}

/** How many entries a policyRules array would silently drop under
 *  `resolvePolicyRules`. Trusted layers use this to refuse silent degradation:
 *  an admin rule that vanishes on a typo must block auto-approval, not just
 *  disappear. */
export function countInvalidPolicyRules(value: unknown): number {
  if (value === undefined) return 0
  if (!Array.isArray(value)) return 1
  return value.filter((raw) => parsePolicyRule(raw) === null).length
}
/** Validate a policy condition's sub-fields; return null if malformed (so a bad
 *  rule is dropped rather than crashing the engine at match time). */
const CONDITION_PATTERN_KEYS = ["action", "resource"] as const
const CONDITION_LIST_KEYS = ["actionClass", "actorProfile", "repositoryTrust"] as const
const CONDITION_FLAG_KEYS = [
  "writesWorkspace",
  "writesExternal",
  "writesTemporary",
  "deletion",
  "executesCode",
  "createsAdHocCode",
  "packageManagement",
  "gitMutation",
  "networkObserved",
  "credentialRead",
  "privilegeEscalation",
  "remoteEnabled",
  "persistence",
] as const

function validateCondition(value: Record<string, unknown>): PolicyCondition | null {
  // An unknown key (usually a typo) must drop the rule: silently discarding it
  // could strip the rule's only condition and turn a narrow rule into a
  // universal match.
  const knownKeys = new Set<string>([
    "always",
    ...CONDITION_PATTERN_KEYS,
    ...CONDITION_LIST_KEYS,
    ...CONDITION_FLAG_KEYS,
  ])
  for (const key of Object.keys(value)) {
    if (!knownKeys.has(key)) return null
  }
  // `always` is the explicit catch-all spelling; it makes sense only alone.
  if (value.always !== undefined) {
    if (value.always !== true || Object.keys(value).length !== 1) return null
    return { always: true }
  }
  const out: Record<string, unknown> = {}
  for (const key of CONDITION_PATTERN_KEYS) {
    if (value[key] === undefined) continue
    if (!isPatternArray(value[key])) return null
    out[key] = value[key]
  }
  // List conditions are matched with `includes()` at match time, so a member
  // outside the closed set (usually a typo) would never match and would
  // silently disable the rule. Rejecting it drops the rule through the normal
  // path, which degrades trusted configs fail-closed instead of losing a
  // restriction quietly. Empty lists never match either, so they are rejected
  // for the same reason.
  if (value.actionClass !== undefined) {
    if (!isClosedSetMemberArray(value.actionClass, VALID_ACTION_CLASS)) return null
    out.actionClass = value.actionClass
  }
  if (value.actorProfile !== undefined) {
    if (!isClosedSetMemberArray(value.actorProfile, ACTOR_PROFILES as ReadonlySet<string>))
      return null
    out.actorProfile = value.actorProfile
  }
  if (value.repositoryTrust !== undefined) {
    if (!isClosedSetMemberArray(value.repositoryTrust, VALID_REPOSITORY_TRUST)) return null
    out.repositoryTrust = value.repositoryTrust
  }
  for (const flag of CONDITION_FLAG_KEYS) {
    if (value[flag] !== undefined) {
      if (typeof value[flag] !== "boolean") return null
      // Capability facts are `true | "unknown"` — never false — so a `false`
      // condition could never match. Reject it instead of ignoring the filter:
      // an ignored condition widens the rule.
      if (value[flag] === false) return null
      out[flag] = value[flag]
    }
  }
  // A condition that validated to nothing would match every request while
  // LOOKING conditioned; catch-alls must be spelled unambiguously (omit `when`
  // entirely, or `{ always: true }`).
  if (Object.keys(out).length === 0) return null
  return out as PolicyCondition
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
}

/** A non-empty array of patterns. Blank or padded text would never match. */
function isPatternArray(value: unknown): value is string[] {
  return isStringArray(value) && value.length > 0 && value.every((v) => v !== "" && v === v.trim())
}

/** A non-empty string array whose members all belong to the closed set. */
function isClosedSetMemberArray(value: unknown, valid: ReadonlySet<string>): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((v) => typeof v === "string" && valid.has(v))
  )
}

export function resolveConfig(options: Record<string, unknown> | undefined): ReviewerConfig {
  const source = options ?? {}
  const model =
    typeof source.model === "string" && source.model.includes("/")
      ? source.model
      : DEFAULT_CONFIG.model
  const variant =
    typeof source.variant === "string" && source.variant.length > 0
      ? source.variant
      : DEFAULT_CONFIG.variant
  const outputFormat = source.outputFormat === "text" ? "text" : "json_schema"
  const systemOneProvider = resolveSystemOneProvider(source.systemOneProvider, model)
  const escalationReviewer = resolveEscalationReviewer(source.escalationReviewer, systemOneProvider)
  const policy =
    typeof source.policy === "string" && source.policy.trim().length > 0
      ? source.policy.trim()
      : undefined
  const auditPath =
    typeof source.auditPath === "string" && source.auditPath.trim().length > 0
      ? source.auditPath.trim()
      : undefined

  return {
    model,
    variant,
    outputFormat,
    ...(escalationReviewer === undefined ? {} : { escalationReviewer }),
    ...(systemOneProvider === undefined ? {} : { systemOneProvider }),
    timeoutMs: boundedInteger(source.timeoutMs, DEFAULT_CONFIG.timeoutMs, 5_000, 600_000),
    ...(source.reviewBudgetMs === undefined
      ? {}
      : { reviewBudgetMs: boundedInteger(source.reviewBudgetMs, 180_000, 5_000, 900_000) }),
    maxContextChars: boundedInteger(
      source.maxContextChars,
      DEFAULT_CONFIG.maxContextChars,
      4_000,
      200_000,
    ),
    maxPartChars: boundedInteger(source.maxPartChars, DEFAULT_CONFIG.maxPartChars, 500, 50_000),
    maxEnrichmentChars: boundedInteger(
      source.maxEnrichmentChars,
      DEFAULT_CONFIG.maxEnrichmentChars,
      1_000,
      100_000,
    ),
    maxIntentChars: boundedInteger(
      source.maxIntentChars,
      DEFAULT_CONFIG.maxIntentChars,
      1_000,
      50_000,
    ),
    transcriptMessages: boundedInteger(
      source.transcriptMessages,
      DEFAULT_CONFIG.transcriptMessages,
      1,
      100,
    ),
    intentMessages: boundedInteger(source.intentMessages, DEFAULT_CONFIG.intentMessages, 1, 50),
    historyMessages: boundedInteger(
      source.historyMessages,
      DEFAULT_CONFIG.historyMessages,
      20,
      500,
    ),
    confidenceThreshold: boundedNumber(
      source.confidenceThreshold,
      DEFAULT_CONFIG.confidenceThreshold,
      0.5,
      1,
    ),
    systemOneConfidenceThreshold: boundedNumber(
      source.systemOneConfidenceThreshold,
      DEFAULT_CONFIG.systemOneConfidenceThreshold,
      0.3,
      1,
    ),
    systemOneReasoningThreshold: boundedNumber(
      source.systemOneReasoningThreshold,
      DEFAULT_CONFIG.systemOneReasoningThreshold,
      0,
      1,
    ),
    systemOneSupportingConfidenceThreshold: boundedNumber(
      source.systemOneSupportingConfidenceThreshold,
      DEFAULT_CONFIG.systemOneSupportingConfidenceThreshold,
      0,
      1,
    ),
    systemOneScopeAlignmentThreshold: boundedNumber(
      source.systemOneScopeAlignmentThreshold,
      DEFAULT_CONFIG.systemOneScopeAlignmentThreshold,
      0,
      1,
    ),
    systemOneIncompleteEvidenceConfidenceThreshold: boundedNumber(
      source.systemOneIncompleteEvidenceConfidenceThreshold,
      DEFAULT_CONFIG.systemOneIncompleteEvidenceConfidenceThreshold,
      0,
      1,
    ),
    retainReviewSessions:
      typeof source.retainReviewSessions === "boolean"
        ? source.retainReviewSessions
        : DEFAULT_CONFIG.retainReviewSessions,
    audit: typeof source.audit === "boolean" ? source.audit : DEFAULT_CONFIG.audit,
    ...(auditPath === undefined ? {} : { auditPath }),
    ...(policy === undefined ? {} : { policy }),
    debug: typeof source.debug === "boolean" ? source.debug : DEFAULT_CONFIG.debug,
    enforcementMode:
      source.enforcementMode === "enforce" ? "enforce" : DEFAULT_CONFIG.enforcementMode,
    reviewScope: source.reviewScope === "always" ? "always" : DEFAULT_CONFIG.reviewScope,
    escalationMode: resolveEscalationMode(source.escalationMode),
    maxSessionDepth: boundedInteger(source.maxSessionDepth, DEFAULT_CONFIG.maxSessionDepth, 1, 32),
    maxParentSessions: boundedInteger(
      source.maxParentSessions,
      DEFAULT_CONFIG.maxParentSessions,
      0,
      32,
    ),
    actorProfiles: resolveActorProfiles(source.actorProfiles),
    riskPolicy: resolveRiskPolicy(source.riskPolicy),
    repositoryTrust: resolveRepositoryTrust(source.repositoryTrust),
    policyRules: resolvePolicyRules(source.policyRules),
    askDecisions:
      typeof source.askDecisions === "boolean" ? source.askDecisions : DEFAULT_CONFIG.askDecisions,
    ...(isStringArray(source.configDegraded) && source.configDegraded.length > 0
      ? { configDegraded: source.configDegraded }
      : {}),
  }
}

function resolveEscalationReviewer(
  value: unknown,
  provider?: SystemOneProviderConfig,
): EscalationReviewerConfig | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return
  const source = value as Record<string, unknown>
  if (
    typeof source.model !== "string" ||
    !source.model.includes("/") ||
    isSystemOneReviewerModel(source.model, provider)
  )
    return
  return {
    model: source.model,
    variant:
      typeof source.variant === "string" && source.variant.length > 0
        ? source.variant
        : DEFAULT_CONFIG.variant,
    outputFormat: source.outputFormat === "text" ? "text" : "json_schema",
    timeoutMs: boundedInteger(source.timeoutMs, DEFAULT_CONFIG.timeoutMs, 5_000, 600_000),
  }
}

export function isValidEscalationReviewer(
  value: unknown,
  provider?: SystemOneProviderConfig,
): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const source = value as Record<string, unknown>
  if (
    typeof source.model !== "string" ||
    !source.model.includes("/") ||
    isSystemOneReviewerModel(source.model, provider)
  )
    return false
  if (source.variant !== undefined && (typeof source.variant !== "string" || !source.variant))
    return false
  if (
    source.outputFormat !== undefined &&
    source.outputFormat !== "text" &&
    source.outputFormat !== "json_schema"
  )
    return false
  if (
    source.timeoutMs !== undefined &&
    (typeof source.timeoutMs !== "number" || !Number.isInteger(source.timeoutMs))
  )
    return false
  return true
}

export function splitModel(model: string): { providerID: string; modelID: string } {
  const slash = model.indexOf("/")
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error(`Invalid reviewer model "${model}"; expected provider/model`)
  }
  return {
    providerID: model.slice(0, slash),
    modelID: model.slice(slash + 1),
  }
}

export function isSystemOneReviewerModel(
  model: string,
  provider?: SystemOneProviderConfig,
): boolean {
  let parsed: { providerID: string; modelID: string }
  try {
    parsed = splitModel(model)
  } catch {
    return false
  }
  // A configured generic provider routes its claimed models through the typed
  // System One API: every model under the provider ID when `modelIDs` is
  // omitted, otherwise only the listed model IDs.
  if (
    provider !== undefined &&
    parsed.providerID === provider.providerID &&
    (provider.modelIDs === undefined || provider.modelIDs.includes(parsed.modelID))
  )
    return true
  // Jev, Liquid d1, and Baseten's decision models use the typed System One API
  // rather than a chat-session transport.
  return (
    ((parsed.providerID === "opencode" || parsed.providerID === "typesafe-ai") &&
      /^jev(?:-|$)/.test(parsed.modelID)) ||
    (parsed.providerID === "commandcode" && parsed.modelID === "typesafe/jev") ||
    (parsed.providerID === "liquid-ai" && LIQUID_DECISION_MODEL.test(parsed.modelID)) ||
    (parsed.providerID === "baseten" && BASETEN_DECISION_MODEL.test(parsed.modelID))
  )
}

/** Liquid's System One family: d1, d1-ultra, d1.3-ultra, and later releases. */
const LIQUID_DECISION_MODEL = /^d\d+(?:[.-][a-z0-9.-]+)?$/

/** Baseten's own System One decision models; its chat models use other names. */
const BASETEN_DECISION_MODEL = /^decision-models\/baseten-[a-z0-9.-]+$/
