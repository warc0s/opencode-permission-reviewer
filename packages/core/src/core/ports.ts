import type {
  ReviewAuditRecord,
  ReviewEnvelope,
  ReviewExecutionResult,
  ReviewerConfig,
} from "../types.ts"
import type { ReviewUiStatus } from "../ui-protocol.ts"
import type { HarnessID } from "./contracts.ts"
import type { ReviewAttempt } from "./review-attempt.ts"

/** Host-independent reads used to recover actor identity and intent. */
export interface ContextReader {
  messages(sessionID: string, directory: string, limit: number): Promise<unknown>
  /** Literal user messages recovered independently of the operational window. */
  intentMessages?(sessionID: string, directory: string, limit: number): Promise<unknown>
  session(sessionID: string, directory: string): Promise<unknown>
}

/** Failures arrive as `error` rather than as a rejection (rejections still possible). */
export interface HostResponse<T = unknown> {
  data?: T
  error?: unknown
}

export interface PermissionReplyCommand {
  requestID: string
  reply: "once" | "reject"
  message?: string
  directory: string
}

/** Reviewer model execution, owned by the host because it may run inside it. */
export interface ReviewBackend {
  /** True for sessions the backend created itself (never reviewed). */
  owns(sessionID: string): boolean
  review(envelope: ReviewEnvelope, attempt: ReviewAttempt): Promise<ReviewExecutionResult>
  waitForIdle(): Promise<void>
}

export interface ReviewBackendHooks {
  log(message: string, details?: unknown): void
  recordReviewerMs(envelope: ReviewEnvelope, ms: number): void
}

/** Everything the review coordinator needs from the harness it runs in. */
export interface ReviewHost {
  readonly harness: HarnessID
  readonly hostVersion?: string | undefined
  /** Version of the adapter package that hosts the review, recorded in audits. */
  readonly pluginVersion: string
  readonly directory: string
  readonly worktree: string
  replyToPermission(reply: PermissionReplyCommand): Promise<HostResponse>
  /**
   * Whether a reply error means another source already resolved the request.
   * A true answer makes the review stand down without replying, so hosts must
   * only match errors that prove the request is no longer pending.
   */
  isAlreadyResolved(error: unknown): boolean
  /** Best-effort status broadcast; absent when the host has no UI channel. */
  readonly publishUiStatus?: ((status: ReviewUiStatus) => Promise<unknown>) | undefined
  readonly writeAudit?: ((record: ReviewAuditRecord) => Promise<void>) | undefined
  contextReader(signal?: AbortSignal): ContextReader
  createReviewBackend(config: ReviewerConfig, hooks: ReviewBackendHooks): ReviewBackend
}
