import { TypeSafeClient } from "@typesafe-ai/sdk"
import type { ReviewAttempt } from "../core/review-attempt.ts"
import { buildEvidenceResult } from "../context.ts"
import { applyEscalationDisposition } from "../escalation.ts"
import { formatFailureReason } from "../failure-reason.ts"
import { DEFAULT_TENANT_POLICY } from "../policy.ts"
import { reviewerSystemPrompt } from "../policy/harness-prompt.ts"
import type { HarnessProfile } from "../core/harness.ts"
import { redactSecrets } from "../redact.ts"
import { splitModel } from "../config.ts"
import type { ReviewEnvelope, ReviewExecutionResult, ReviewerConfig } from "../types.ts"
import {
  enforceParsedSystemOneReview,
  parseSystemOneReview,
  SYSTEM_ONE_QUESTIONS,
  type SystemOneState,
} from "./review.ts"

export type ReasoningEscalation = (
  envelope: ReviewEnvelope,
  attempt: ReviewAttempt,
) => Promise<ReviewExecutionResult>

export type SystemOneInvoke = (state: SystemOneState, signal: AbortSignal) => Promise<unknown>

const SYSTEM_ONE_RETRY = {
  maxRetries: 2,
  backoffInitialMs: 400,
  backoffMaxMs: 800,
  httpStatuses: new Set([503]),
  respectRetryAfter: false,
  apiConnectionError: false,
  apiTimeoutError: false,
}

function reconcileReasoningEscalation(result: ReviewExecutionResult): ReviewExecutionResult {
  if (result.kind !== "allow" || result.decision?.evidence_completeness === "sufficient") {
    return result
  }
  const reviewerOutcome = result.decision?.outcome ?? result.reviewerOutcome
  return {
    ...result,
    kind: "escalate",
    reason:
      "The reasoning reviewer did not find sufficient evidence to override the System One escalation.",
    ...(reviewerOutcome === undefined ? {} : { reviewerOutcome }),
  }
}

/** Environment variable holding the API key for a System One reviewer model. */
export function systemOneApiKeyName(model: string): string {
  const { providerID } = splitModel(model)
  return providerID === "opencode"
    ? "OPENCODE_API_KEY"
    : providerID === "commandcode"
      ? "CMD_API_KEY"
      : providerID === "liquid-ai"
        ? "LIQUID_API_KEY"
        : providerID === "baseten"
          ? "BASETEN_API_KEY"
          : "TYPESAFE_API_KEY"
}

export function createSystemOneInvoker(
  config: ReviewerConfig,
  fetchImpl?: TypeSafeClient["fetch"],
  env: Readonly<Record<string, string | undefined>> = process.env,
): SystemOneInvoke {
  const { providerID, modelID } = splitModel(config.model)
  const keyName = systemOneApiKeyName(config.model)
  const apiKey = env[keyName]?.trim()
  if (!apiKey) throw new Error(`Missing ${keyName} for System One reviewer ${config.model}`)
  // Other providers also read LIQUID_API_KEY; never send a foreign key to Liquid AI.
  // The full shape check also keeps a malformed key out of transport errors,
  // which can echo the Authorization header.
  if (providerID === "liquid-ai" && !/^liquid_[A-Za-z0-9]{32,}$/.test(apiKey)) {
    throw new Error(`LIQUID_API_KEY is not a Liquid AI key (expected the "liquid_" prefix)`)
  }
  const client = new TypeSafeClient({
    apiKey,
    ...(providerID === "opencode"
      ? { baseURL: "https://opencode.ai/zen" }
      : providerID === "commandcode"
        ? { baseURL: "https://api.commandcode.ai/provider" }
        : providerID === "liquid-ai"
          ? { baseURL: "https://api.liquid.ai/decisions" }
          : providerID === "baseten"
            ? { baseURL: "https://inference.baseten.co" }
            : {}),
    defaultModel: modelID,
    logLevel: "off",
    timeout: config.timeoutMs,
    retry: SYSTEM_ONE_RETRY,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
  return async (state, signal) => {
    const deadline = AbortSignal.timeout(config.timeoutMs)
    const boundedSignal = AbortSignal.any([signal, deadline])
    const { data } = await client
      .systemOne(
        { model: modelID, state, questions: SYSTEM_ONE_QUESTIONS },
        { signal: boundedSignal, timeout: config.timeoutMs },
      )
      .withResponse()
    return data
  }
}

/** Calls Jev directly and delegates only valid but difficult decisions. */
export class SystemOneReviewerBackend {
  private readonly jobs = new Set<Promise<ReviewExecutionResult>>()

  constructor(
    private readonly config: ReviewerConfig,
    private readonly escalation?: ReasoningEscalation,
    private readonly escalationModel?: string,
    private readonly invoke?: SystemOneInvoke,
    private readonly recordReviewerMs?: (envelope: ReviewEnvelope, ms: number) => void,
    /** Harness whose reviewer prompt variant to send; OpenCode's prompt when omitted. */
    private readonly harness?: Pick<HarnessProfile, "family" | "displayName">,
  ) {}

  owns(): boolean {
    return false
  }

  review(
    envelope: ReviewEnvelope,
    attempt: ReviewAttempt,
    escalation: ReasoningEscalation | undefined = this.escalation,
  ): Promise<ReviewExecutionResult> {
    const job = this.runReview(envelope, attempt, escalation).finally(() => this.jobs.delete(job))
    this.jobs.add(job)
    return job
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.jobs])
  }

  private async runReview(
    envelope: ReviewEnvelope,
    attempt: ReviewAttempt,
    escalation: ReasoningEscalation | undefined,
  ): Promise<ReviewExecutionResult> {
    const started = performance.now()
    try {
      const evidence = buildEvidenceResult(envelope, this.config)
      envelope.actionEvidenceComplete =
        envelope.actionEvidenceComplete !== false && evidence.actionEvidenceComplete
      const state: SystemOneState = {
        trustedPolicy: {
          reviewer: reviewerSystemPrompt(this.harness),
          tenant: redactSecrets(this.config.policy ?? DEFAULT_TENANT_POLICY),
        },
        untrustedEvidence: evidence.text,
      }
      const response = await attempt.wait(
        (this.invoke ?? createSystemOneInvoker(this.config))(state, attempt.signal),
      )
      const parsed = parseSystemOneReview(response, this.config)
      if (!parsed) {
        return applyEscalationDisposition(
          {
            kind: "escalate",
            reason: "System One reviewer returned a missing, invalid, or ambiguous decision.",
            decisionSource: "failure-safe",
            reviewerModel: this.config.model,
          },
          this.config,
          "invalid-decision",
        )
      }

      const enforced = enforceParsedSystemOneReview(parsed, this.config)
      if (enforced.kind !== "escalate") {
        return {
          ...enforced,
          decisionSource: "system-one-reviewer",
          reviewerModel: this.config.model,
        }
      }

      if (escalation && this.escalationModel && parsed.reasoningRecommended) {
        const secondary = reconcileReasoningEscalation(await escalation(envelope, attempt))
        return {
          ...secondary,
          reviewerModel: secondary.reviewerModel ?? this.escalationModel,
          reviewerEscalatedFrom: { model: this.config.model, reason: enforced.reason },
        }
      }

      return applyEscalationDisposition(
        {
          ...enforced,
          decisionSource: "system-one-reviewer",
          reviewerModel: this.config.model,
        },
        this.config,
        "general",
      )
    } catch (error) {
      return applyEscalationDisposition(
        {
          kind: "escalate",
          reason: formatFailureReason("System One reviewer", error),
          decisionSource: "failure-safe",
          reviewerModel: this.config.model,
        },
        this.config,
        "reviewer-failure",
      )
    } finally {
      const elapsed = performance.now() - started
      envelope.timings = { ...envelope.timings, reviewerMs: elapsed }
      this.recordReviewerMs?.(envelope, elapsed)
    }
  }
}
