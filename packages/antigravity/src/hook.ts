import { randomUUID } from "node:crypto"
import { DEFAULT_CONFIG, reviewBudgetMs } from "@permission-reviewer/core/config.ts"
import { loadResolvedConfig } from "@permission-reviewer/core/config/loader.ts"
import {
  assembleEvidence,
  defaultEvidenceProviders,
} from "@permission-reviewer/core/context/evidence-assembler.ts"
import { ANTIGRAVITY } from "@permission-reviewer/core/core/harness.ts"
import { ReviewAttempt } from "@permission-reviewer/core/core/review-attempt.ts"
import { evaluateReview } from "@permission-reviewer/core/core/review-engine.ts"
import { withTimeout } from "@permission-reviewer/core/core/timeout.ts"
import { createAuditWriter } from "@permission-reviewer/core/audit.ts"
import {
  applyEscalationDisposition,
  type EscalationCategory,
} from "@permission-reviewer/core/escalation.ts"
import type { EvidenceProvider } from "@permission-reviewer/core/evidence/provider.ts"
import { formatFailureReason } from "@permission-reviewer/core/failure-reason.ts"
import type { SystemOneInvoke } from "@permission-reviewer/core/system-one/backend.ts"
import type {
  ReviewAuditRecord,
  ReviewEnvelope,
  ReviewExecutionResult,
  ReviewerConfig,
} from "@permission-reviewer/core/types.ts"
import { buildAuditRecord } from "./audit-record.ts"
import { encodeDecision, passthroughDecision, type HookDecision } from "./decision-codec.ts"
import { parseHookPayload, type ParsedHookPayload } from "./hook-payload.ts"
import {
  normalizeAntigravityToolCall,
  type NormalizedAntigravityRequest,
} from "./permission-codec.ts"
import type { OpenCodeExec } from "./opencode-process.ts"
import { createAntigravityReviewer } from "./reviewer-backend.ts"
import { createAntigravityContextReader } from "./transcript-reader.ts"

/**
 * One agy PreToolUse hook invocation: parse the payload, review the tool call
 * with the shared engine, and return the decision to print. Pure apart from
 * the injected dependencies; the CLI owns stdin/stdout and the process.
 *
 * Fail-closed contract: every path returns a decision, and no failure (bad
 * input, config that cannot be loaded or is degraded, a thrown error, the
 * deadline) can produce `auto_approve`. Failures take the same failure-safe
 * route as OpenCode V2 (`applyEscalationDisposition`), so `escalationMode`
 * decides between asking the human and denying.
 *
 * Stateless between invocations (each tool call is a new process): the
 * approved-script registry and ask-decision capture of the OpenCode plugin do
 * not persist here. The emergency brake and the declarative policy are
 * per-request and always apply.
 */

/** agy's default hook timeout when the registration does not set one. */
export const DEFAULT_HOOK_TIMEOUT_SECONDS = 30

/** Longest hook timeout accepted (`--hook-timeout`, `init --timeout`). */
export const MAX_HOOK_TIMEOUT_SECONDS = 3600

/** A whole number of seconds in 1..MAX_HOOK_TIMEOUT_SECONDS; anything else
 *  (NaN, Infinity, fractions, out of range) is agy's default. A deadline must
 *  always exist. */
export function normalizeHookTimeoutSeconds(value: number | undefined): number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_HOOK_TIMEOUT_SECONDS
    ? value
    : DEFAULT_HOOK_TIMEOUT_SECONDS
}

/** Time kept between the internal deadline and agy's kill: process start-up,
 *  audit append and writing the decision. */
export const HOOK_SAFETY_MARGIN_MS = 3_000

/** Longest the audit append may delay the decision. */
const AUDIT_WAIT_MS = 1_000

/** The process watchdog fires this long before agy's kill. Everything in
 *  runHook (review and audit) finishes before that point. */
export const WATCHDOG_LEAD_MS = 1_000

export type HookInput = { ok: true; text: string } | { ok: false; reason: string }

export interface RunHookOptions {
  input: HookInput
  /** Home directory of the user agy runs as (transcripts, defaults). */
  home: string
  env: Readonly<Record<string, string | undefined>>
  /** The timeout agy enforces on this hook, in seconds. */
  hookTimeoutSeconds?: number | undefined
  now?: (() => number) | undefined
  /** When the process started; the deadline counts from here. */
  startedAt?: number | undefined
  /** Trusted config for a workspace (the loader with the Antigravity profile by default). */
  loadConfig?: ((directory: string | undefined) => ReviewerConfig) | undefined
  /** Reviewer model transport (the provider API by default). */
  invoke?: SystemOneInvoke | undefined
  /** OpenCode process executor for non-System One models (spawns the real
   *  `opencode` by default). */
  openCodeExec?: OpenCodeExec | undefined
  evidenceProviders?: (() => EvidenceProvider[]) | undefined
  /** Audit sink; the configured JSONL writer when omitted, none when null. */
  audit?: ((record: ReviewAuditRecord) => Promise<void>) | null | undefined
  log?: ((message: string, details?: unknown) => void) | undefined
  newID?: (() => string) | undefined
  /** The input already parsed (decideHook parses it once). */
  parsed?: ParsedHookPayload | undefined
  /** Filled in as the review progresses, so the process watchdog can audit
   *  its own answer without loading the configuration again. */
  progress?: HookProgress | undefined
}

export interface HookProgress {
  reviewID?: string
  generation?: string
  config?: ReviewerConfig
  action?: { tool: string; args: Record<string, unknown> }
  state?: () => {
    normalized: NormalizedAntigravityRequest | undefined
    envelope: ReviewEnvelope | undefined
  }
}

export interface HookOutcome {
  decision: HookDecision
  result: ReviewExecutionResult
}

export async function runHook(options: RunHookOptions): Promise<HookOutcome> {
  const now = options.now ?? Date.now
  const startedAt = options.startedAt ?? now()
  const newID = options.newID ?? randomUUID
  const log =
    options.log ??
    ((message: string, details?: unknown) =>
      console.error(`[${ANTIGRAVITY.cliName}] ${message}`, details ?? ""))
  const reviewID = newID()
  const generation = newID()
  const hookTimeoutMs = normalizeHookTimeoutSeconds(options.hookTimeoutSeconds) * 1000
  const hookDeadline = startedAt + hookTimeoutMs - HOOK_SAFETY_MARGIN_MS

  const parsed =
    options.parsed ??
    (options.input.ok
      ? parseHookPayload(options.input.text)
      : { ok: false as const, reason: options.input.reason })
  const progress = options.progress
  if (progress) {
    progress.reviewID = reviewID
    progress.generation = generation
    if (parsed.ok) progress.action = { tool: parsed.payload.toolCall.name, args: parsed.args }
  }

  // Without a config the escalation mode is unknown: deny is the only
  // disposition that is safe for every setting. An unparseable payload names
  // no workspace, so only the trusted layers apply to its failure.
  let config: ReviewerConfig = { ...DEFAULT_CONFIG, escalationMode: "deny" }
  let configError: string | undefined
  try {
    const load =
      options.loadConfig ??
      ((directory: string | undefined) =>
        loadResolvedConfig(undefined, directory, "trusted", ANTIGRAVITY))
    config = load(parsed.ok ? parsed.payload.cwd : undefined)
  } catch (error) {
    configError = formatFailureReason("reviewer configuration", error)
  }
  if (progress) progress.config = config

  const fail = (reason: string, category: EscalationCategory = "general") =>
    applyEscalationDisposition(
      { kind: "escalate", reason, decisionSource: "failure-safe" },
      config,
      category,
    )

  let result: ReviewExecutionResult
  let normalized: NormalizedAntigravityRequest | undefined
  let envelope: ReviewEnvelope | undefined
  if (progress) progress.state = () => ({ normalized, envelope })
  if (!parsed.ok) {
    result = fail(`The hook input could not be reviewed: ${parsed.reason}.`)
  } else if (configError !== undefined) {
    result = fail(configError)
  } else {
    const budget = Math.min(reviewBudgetMs(config), hookDeadline - now())
    if (budget <= 0) {
      result = fail("No time was left to review the tool call before the hook timeout.")
    } else {
      const attempt = new ReviewAttempt(generation, budget, now, () => reviewID)
      try {
        const current = normalizeAntigravityToolCall(
          parsed,
          { reviewID, generation, hostVersion: "unknown" },
          { home: options.home },
        )
        normalized = current
        const request = current.request
        const reader = createAntigravityContextReader(parsed.payload, options.home)
        const reviewer = createAntigravityReviewer(config, {
          env: options.env,
          invoke: options.invoke,
          openCodeExec: options.openCodeExec,
          untrustedRoots: [parsed.payload.cwd, current.worktree, current.evidenceDirectory],
          home: options.home,
        })
        const providers = options.evidenceProviders ?? defaultEvidenceProviders
        result = await attempt.wait(
          evaluateReview(request, config, {
            harness: ANTIGRAVITY,
            active: () => attempt.active(),
            // Hooks never see the reviewer's own calls: it runs no agy session.
            auxiliarySession: () => false,
            collect: async () => {
              envelope = await assembleEvidence(request, providers(), {
                client: reader,
                directory: current.evidenceDirectory,
                worktree: current.worktree,
                config,
              })
              // Conversation evidence the reviewer cannot rely on (the transcript
              // contradicting the host) blocks an approval like an incomplete action.
              const transcriptReasons = reader.context().incompleteReasons ?? []
              for (const reason of transcriptReasons) {
                if (!current.incompleteReasons.includes(reason))
                  current.incompleteReasons.push(reason)
                current.actionEvidenceComplete = false
              }
              envelope.actionEvidenceComplete =
                envelope.actionEvidenceComplete !== false && current.actionEvidenceComplete
              return envelope
            },
            review: (evidence) => reviewer(evidence, attempt),
            observe: () => {},
          }),
        )
        if (!attempt.active())
          result = fail("The review deadline expired before a decision was reached.")
      } catch (error) {
        result = attempt.active()
          ? fail(formatFailureReason("permission review hook", error))
          : fail("The review deadline expired before a decision was reached.")
      } finally {
        attempt.close("finished")
      }
    }
  }

  result = enforceApprovalInvariants(result, config, normalized, envelope, fail)
  if (result.kind !== "allow" && normalized && normalized.incompleteReasons.length > 0)
    result = {
      ...result,
      reason: `${result.reason} Incomplete action evidence: ${normalized.incompleteReasons.join("; ")}.`,
    }
  const decision = encodeDecision(result)

  try {
    const audit =
      options.audit === null
        ? undefined
        : (options.audit ?? createAuditWriter(config, log, ANTIGRAVITY.defaultAuditPath))
    if (audit) {
      const record = buildAuditRecord({
        reviewID,
        generation,
        startedAt,
        now: now(),
        config,
        result,
        decision,
        normalized,
        envelope,
        ...(parsed.ok ? { action: { tool: parsed.payload.toolCall.name, args: parsed.args } } : {}),
      })
      // The audit ends a second before the watchdog would answer instead.
      const wait = Math.min(
        AUDIT_WAIT_MS,
        hookDeadline + HOOK_SAFETY_MARGIN_MS - WATCHDOG_LEAD_MS - 1_000 - now(),
      )
      if (wait > 0) await withTimeout(audit(record), wait)
      else log("audit record skipped: no time left before the hook timeout")
    }
  } catch (error) {
    log("audit record failed", formatFailureReason("audit", error))
  }
  return { decision, result }
}

/** Last line of defense, independent of the engine: an approval stands only
 *  when the configuration is intact and the whole action reached the
 *  reviewer. */
function enforceApprovalInvariants(
  result: ReviewExecutionResult,
  config: ReviewerConfig,
  normalized: NormalizedAntigravityRequest | undefined,
  envelope: ReviewEnvelope | undefined,
  fail: (reason: string) => ReviewExecutionResult,
): ReviewExecutionResult {
  if (result.kind !== "allow") return result
  if (normalized === undefined || envelope === undefined)
    return fail("Approval without a reviewed action was discarded.")
  if ((config.configDegraded?.length ?? 0) > 0)
    return fail(
      `Automatic approval is disabled: the reviewer configuration is degraded (${config.configDegraded!.join("; ")}).`,
    )
  if (!normalized.actionEvidenceComplete || envelope.actionEvidenceComplete === false)
    return fail("Automatic approval is blocked: the reviewer did not see the complete action.")
  return result
}

/**
 * The hook's answer for one invocation. A tool in PASSTHROUGH_TOOLS (exact
 * name, valid payload) is handed back to agy at once with `allow`: no config,
 * evidence, model or audit. Everything else, including unknown tools and any
 * payload that does not parse, goes through runHook.
 */
export async function decideHook(options: RunHookOptions): Promise<HookDecision> {
  const parsed = options.input.ok ? parseHookPayload(options.input.text) : undefined
  if (parsed?.ok) {
    const passthrough = passthroughDecision(parsed.payload.toolCall.name)
    if (passthrough !== undefined) return passthrough
  }
  return (await runHook(parsed === undefined ? options : { ...options, parsed })).decision
}

/**
 * Best-effort audit record for the watchdog's answer, written after that
 * answer is on stdout: it cannot delay or change it. Reuses what runHook
 * already loaded; the trusted config is read here only when runHook never got
 * that far (for instance, stdin never arrived). Never throws.
 */
export async function auditWatchdogDecision(
  progress: HookProgress,
  decision: HookDecision,
  options: {
    startedAt: number
    now?: (() => number) | undefined
    log?: ((message: string, details?: unknown) => void) | undefined
    loadConfig?: ((directory: string | undefined) => ReviewerConfig) | undefined
    audit?: ((record: ReviewAuditRecord) => Promise<void>) | undefined
  },
): Promise<void> {
  const log = options.log ?? (() => {})
  try {
    const config =
      progress.config ??
      (
        options.loadConfig ??
        ((directory: string | undefined) =>
          loadResolvedConfig(undefined, directory, "trusted", ANTIGRAVITY))
      )(undefined)
    const audit = options.audit ?? createAuditWriter(config, log, ANTIGRAVITY.defaultAuditPath)
    if (!audit) return
    const state = progress.state?.()
    const record = buildAuditRecord({
      reviewID: progress.reviewID ?? randomUUID(),
      generation: progress.generation ?? randomUUID(),
      startedAt: options.startedAt,
      now: (options.now ?? Date.now)(),
      config,
      result: { kind: "deny", reason: decision.reason, decisionSource: "failure-safe" },
      decision,
      normalized: state?.normalized,
      envelope: state?.envelope,
      action: progress.action,
    })
    await audit(record)
  } catch (error) {
    log("watchdog audit record failed", formatFailureReason("audit", error))
  }
}
