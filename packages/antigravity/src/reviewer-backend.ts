import { isSystemOneReviewerModel } from "@permission-reviewer/core/config.ts"
import { ANTIGRAVITY, sharedConfigPath } from "@permission-reviewer/core/core/harness.ts"
import type { ReviewAttempt } from "@permission-reviewer/core/core/review-attempt.ts"
import { applyEscalationDisposition } from "@permission-reviewer/core/escalation.ts"
import { formatFailureReason } from "@permission-reviewer/core/failure-reason.ts"
import {
  createSystemOneInvoker,
  SystemOneReviewerBackend,
  systemOneApiKeyName,
  type SystemOneInvoke,
} from "@permission-reviewer/core/system-one/backend.ts"
import type {
  ReviewEnvelope,
  ReviewExecutionResult,
  ReviewerConfig,
} from "@permission-reviewer/core/types.ts"

/**
 * Reviewer model for agy hooks. A hook is a short-lived process with no host
 * session to run a chat reviewer in, so only System One models (called
 * directly on the provider API) are supported.
 *
 * Limitation: there is no reasoning-reviewer escalation here (that reviewer
 * runs inside an OpenCode session); a System One `escalate` goes straight to
 * the human, and `escalationReviewer` is ignored.
 */

export interface AntigravityReviewerOptions {
  env: Readonly<Record<string, string | undefined>>
  /** Model transport; the provider API when omitted. */
  invoke?: SystemOneInvoke | undefined
  home: string
}

export type AntigravityReviewer = (
  envelope: ReviewEnvelope,
  attempt: ReviewAttempt,
) => Promise<ReviewExecutionResult>

/** Why the configured model cannot review agy requests, if it cannot. */
export function reviewerUnavailableReason(
  config: ReviewerConfig,
  options: Pick<AntigravityReviewerOptions, "env" | "invoke" | "home">,
): string | undefined {
  if (!isSystemOneReviewerModel(config.model))
    return `the reviewer model "${config.model}" is not supported for ${ANTIGRAVITY.displayName}: only System One models (for example typesafe-ai/jev) run outside an OpenCode session. Set "model" in the "harnesses": { "antigravity": { … } } section of ${sharedConfigPath(options.home)} or in ${ANTIGRAVITY.globalConfigPath(options.home)}`
  if (options.invoke !== undefined) return undefined
  const keyName = systemOneApiKeyName(config.model)
  if (!options.env[keyName]?.trim())
    return `${keyName} is not set in the environment agy runs hooks with; export it before starting agy to review with ${config.model}`
  return undefined
}

export function createAntigravityReviewer(
  config: ReviewerConfig,
  options: AntigravityReviewerOptions,
): AntigravityReviewer {
  return async (envelope, attempt) => {
    const unavailable = (reason: string) =>
      applyEscalationDisposition(
        {
          kind: "escalate",
          reason: `Automatic review is unavailable: ${reason}.`,
          decisionSource: "failure-safe",
          reviewerModel: config.model,
        },
        config,
        "reviewer-failure",
      )
    const problem = reviewerUnavailableReason(config, options)
    if (problem !== undefined) return unavailable(problem)
    let invoke: SystemOneInvoke
    try {
      invoke = options.invoke ?? createSystemOneInvoker(config, undefined, options.env)
    } catch (error) {
      // e.g. a key with the wrong shape for its provider
      return unavailable(formatFailureReason("System One reviewer setup", error))
    }
    const backend = new SystemOneReviewerBackend(
      config,
      undefined,
      undefined,
      invoke,
      undefined,
      ANTIGRAVITY,
    )
    return backend.review(envelope, attempt)
  }
}
