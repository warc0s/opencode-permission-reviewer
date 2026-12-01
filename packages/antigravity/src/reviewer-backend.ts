import { isSystemOneReviewerModel } from "@permission-reviewer/core/config.ts"
import type { ReviewAttempt } from "@permission-reviewer/core/core/review-attempt.ts"
import { applyEscalationDisposition } from "@permission-reviewer/core/escalation.ts"
import { formatFailureReason } from "@permission-reviewer/core/failure-reason.ts"
import {
  createSystemOneInvoker,
  SystemOneReviewerBackend,
  systemOneApiKeyName,
  type SystemOneInvoke,
} from "@permission-reviewer/core/system-one/backend.ts"
import { ANTIGRAVITY } from "@permission-reviewer/core/core/harness.ts"
import type {
  ReviewEnvelope,
  ReviewExecutionResult,
  ReviewerConfig,
} from "@permission-reviewer/core/types.ts"
import type { OpenCodeExec } from "./opencode-process.ts"
import { reviewWithOpenCode } from "./opencode-reviewer.ts"

/**
 * Reviewer model for agy hooks. A hook is a short-lived process with no host
 * session of its own, so the backend is chosen by model:
 *
 * - a System One model is called directly on its provider API;
 * - any other model runs through the user's OpenCode CLI in an isolated,
 *   tool-free reviewer session (`opencode-reviewer.ts`).
 *
 * Every problem (missing key or binary, service down, invalid output) is a
 * failure-safe escalation whose reason says how to fix it; none approves.
 *
 * Limitation: there is no reasoning-reviewer escalation here; a System One
 * `escalate` goes straight to the human, and `escalationReviewer` is ignored.
 */

export interface AntigravityReviewerOptions {
  env: Readonly<Record<string, string | undefined>>
  /** System One model transport; the provider API when omitted. */
  invoke?: SystemOneInvoke | undefined
  /** OpenCode process executor; the real binary when omitted. */
  openCodeExec?: OpenCodeExec | undefined
  /** Directories the reviewed workspace controls; the OpenCode route uses
   *  no binary, path or variable inside them. */
  untrustedRoots?: readonly string[] | undefined
  home: string
}

export type AntigravityReviewer = (
  envelope: ReviewEnvelope,
  attempt: ReviewAttempt,
) => Promise<ReviewExecutionResult>

/** Which backend reviews with this model. */
export function reviewerRoute(config: Pick<ReviewerConfig, "model">): "system-one" | "opencode" {
  return isSystemOneReviewerModel(config.model) ? "system-one" : "opencode"
}

/** Why the configured System One model cannot review agy requests, if it
 *  cannot. The OpenCode route checks its own requirements per review. */
export function reviewerUnavailableReason(
  config: ReviewerConfig,
  options: Pick<AntigravityReviewerOptions, "env" | "invoke" | "home">,
): string | undefined {
  if (reviewerRoute(config) !== "system-one") return undefined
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
    if (reviewerRoute(config) === "opencode")
      return reviewWithOpenCode(config, envelope, attempt, {
        env: options.env,
        home: options.home,
        exec: options.openCodeExec,
        untrustedRoots: options.untrustedRoots,
      })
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
