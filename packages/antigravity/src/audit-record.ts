import { createHash } from "node:crypto"
import { REVIEWER_PROMPT_VERSION } from "@permission-reviewer/core/policy.ts"
import type {
  ReviewAuditRecord,
  ReviewEnvelope,
  ReviewExecutionResult,
  ReviewerConfig,
} from "@permission-reviewer/core/types.ts"
import packageInfo from "../package.json"
import type { HookDecision } from "./decision-codec.ts"
import type { NormalizedAntigravityRequest } from "./permission-codec.ts"

export interface AuditInput {
  reviewID: string
  generation: string
  startedAt: number
  now: number
  config: ReviewerConfig
  result: ReviewExecutionResult
  decision: HookDecision
  /** Absent when the payload could not be parsed. */
  normalized?: NormalizedAntigravityRequest | undefined
  envelope?: ReviewEnvelope | undefined
  /** Raw tool identity for the fingerprint (parsed payloads only). */
  action?: { tool: string; args: Record<string, unknown> } | undefined
}

/** One audit record per hook invocation, in the same schema OpenCode V2 writes
 *  (hostGeneration "antigravity"). */
export function buildAuditRecord(input: AuditInput): ReviewAuditRecord {
  const { result, envelope, normalized } = input
  return {
    schemaVersion: 3,
    decisionSchemaVersion: 2,
    pluginVersion: packageInfo.version,
    promptVersion: REVIEWER_PROMPT_VERSION,
    reviewerModel: result.reviewerModel ?? input.config.model,
    effectiveConfigHash: createHash("sha256").update(JSON.stringify(input.config)).digest("hex"),
    ...(input.action
      ? {
          actionFingerprint:
            "antigravity:" +
            createHash("sha256")
              .update(JSON.stringify({ tool: input.action.tool, args: input.action.args }))
              .digest("hex"),
        }
      : {}),
    reviewID: input.reviewID,
    requestID: input.reviewID,
    ...(normalized?.hostRequestID === undefined ? {} : { hostRequestID: normalized.hostRequestID }),
    hostGeneration: "antigravity",
    generation: input.generation,
    ...(normalized
      ? { directory: normalized.directory, nativeAction: normalized.nativeAction }
      : {}),
    sessionID: normalized?.request.sessionID ?? "unknown",
    permission: normalized?.request.permission ?? "unknown",
    timestamp: new Date(input.now).toISOString(),
    durationMs: Math.max(0, input.now - input.startedAt),
    outcome: result.kind,
    reason: result.reason,
    decisionSource: result.decisionSource ?? "failure-safe",
    ...(result.decision
      ? {
          reviewerOutcome: result.decision.outcome,
          riskLevel: result.decision.risk_level,
          userAuthorization: result.decision.user_authorization,
          scopeAlignment: result.decision.scope_alignment,
          confidence: result.decision.confidence,
        }
      : {}),
    ...(result.escalationDisposition
      ? { escalationDisposition: result.escalationDisposition }
      : {}),
    ...(envelope?.policyTrace ? { policyTrace: envelope.policyTrace } : {}),
    ...(envelope?.evidenceCompleteness || normalized?.incompleteReasons.length
      ? {
          ...(envelope?.evidenceCompleteness
            ? { evidenceCompleteness: envelope.evidenceCompleteness.overall }
            : {}),
          warnings: [
            ...(envelope?.evidenceCompleteness?.reasons ?? []),
            ...(normalized?.incompleteReasons ?? []),
          ],
        }
      : {}),
    ...(envelope?.sshAudit.length ? { ssh: envelope.sshAudit } : {}),
    ...(envelope?.verifiedScript
      ? {
          verifiedScript: {
            sha256: envelope.verifiedScript.sha256,
            status: envelope.verifiedScript.status,
            ...(envelope.verifiedScript.bytes === undefined
              ? {}
              : { bytes: envelope.verifiedScript.bytes }),
          },
        }
      : {}),
    ...(envelope?.actor
      ? {
          rootSessionID: envelope.actor.rootSessionID.value,
          actor: {
            ...(envelope.actor.agentName.value ? { name: envelope.actor.agentName.value } : {}),
            profile: envelope.actor.profile.value,
            identityCompleteness: envelope.actor.identityCompleteness,
            identitySource: envelope.actor.agentName.source,
            confidence: envelope.actor.agentName.confidence,
            delegationDepth: envelope.actor.delegationDepth.value,
          },
        }
      : {}),
    application: input.decision.decision === "force_ask" ? "human-pending" : "evaluation-returned",
    ...(envelope?.timings ? { timings: envelope.timings } : {}),
  }
}
