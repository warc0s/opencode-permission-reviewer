import type { ReviewBackend } from "@permission-reviewer/core/core/ports.ts"
import { isSystemOneReviewerModel } from "@permission-reviewer/core/config.ts"
import { SystemOneReviewerBackend } from "@permission-reviewer/core/system-one/backend.ts"
import type { ReviewEnvelope, ReviewerConfig } from "@permission-reviewer/core/types.ts"
import type { RuntimeContext } from "../types.ts"
import { V1ReviewerBackend } from "./reviewer-backend.ts"

export type V1ReviewBackend = ReviewBackend

function escalationConfig(config: ReviewerConfig): ReviewerConfig | undefined {
  const escalation = config.escalationReviewer
  if (!escalation) return
  const base = { ...config }
  delete base.escalationReviewer
  return {
    ...base,
    ...escalation,
  }
}

export function createV1ReviewerBackend(
  ctx: RuntimeContext,
  config: ReviewerConfig,
  log: (message: string, details?: unknown) => void,
  recordReviewerMs: (envelope: ReviewEnvelope, ms: number) => void,
): V1ReviewBackend {
  if (!isSystemOneReviewerModel(config.model)) {
    return new V1ReviewerBackend(ctx, config, log, recordReviewerMs)
  }
  const secondaryConfig = escalationConfig(config)
  const secondary = secondaryConfig
    ? new V1ReviewerBackend(ctx, secondaryConfig, log, recordReviewerMs)
    : undefined
  const primary = new SystemOneReviewerBackend(
    config,
    secondary ? (envelope, attempt) => secondary.review(envelope, attempt) : undefined,
    secondaryConfig?.model,
    undefined,
    recordReviewerMs,
  )
  return {
    owns: (sessionID) => secondary?.owns(sessionID) ?? false,
    review: (envelope, attempt) => primary.review(envelope, attempt),
    waitForIdle: async () => {
      await Promise.all([primary.waitForIdle(), secondary?.waitForIdle()])
    },
  }
}
