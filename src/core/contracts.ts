import type { PermissionRequest, ReviewExecutionResult } from "../types.ts"

/**
 * Harness that raised the request. "v1"/"v2" are the OpenCode generations and
 * stay as-is because audit records already persist them as `hostGeneration`.
 */
export type HarnessID = "v1" | "v2" | "antigravity"

export interface NormalizedReviewRequest {
  reviewID: string
  hostRequestID?: string
  host: HarnessID
  hostVersion: string
  generation: string
  directory: string
  nativeAction: string
  actionEvidenceComplete: boolean
  request: PermissionRequest
}

export type ReviewResult = ReviewExecutionResult

/**
 * A host reported that permission request `requestID` reached a terminal
 * answer from some source (a human, another client, or this reviewer's own
 * reply). Harness adapters translate their native "replied" events into this
 * fact; the coordinator decides whether it supersedes an in-flight review.
 */
export interface ExternalResolution {
  requestID: string
}

/** Receiving an approval does not prove that a tool executed. */
export type ApplicationResult =
  | "evaluation-returned"
  | "reply-accepted"
  | "human-pending"
  | "superseded"
  | "cancelled"
  | "unknown"
