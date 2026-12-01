// Compatibility facade.
//
// The review lifecycle lives in ./core/review-coordinator.ts
// (ReviewCoordinator), which talks to the host only through the ports in
// ./core/ports.ts. The OpenCode transport wiring lives in ./opencode/ and event
// normalization in ./opencode/event-normalizer.ts. This module keeps the
// previous public surface under the historical names so existing consumers
// (tests/helpers.ts, tests/runtime.test.ts, src/index.ts) keep compiling:
// ApprovalReviewerRuntime still takes a V1 RuntimeContext and adapts it to the
// ports. New code should import from the canonical modules. The TUI entry
// imports extractPermissionRequest from ./opencode/event-normalizer.ts directly
// so it never evaluates the server engine. handlePermissionReply keeps taking
// the raw V1 event and translates it to the neutral notifyResolvedExternally.

import { ReviewCoordinator } from "@permission-reviewer/core/core/review-coordinator.ts"
import type { AskDecisionSource } from "@permission-reviewer/core/context/ask-decisions.ts"
import { extractPermissionReply } from "./opencode/event-normalizer.ts"
import type { EvidenceProvider } from "@permission-reviewer/core/evidence/provider.ts"
import type { RuntimeContext } from "./opencode/types.ts"
import { createV1ReviewHost } from "./opencode/v1/review-host.ts"
import type { ReviewerConfig } from "@permission-reviewer/core/types.ts"

export class ApprovalReviewerRuntime extends ReviewCoordinator {
  constructor(
    ctx: RuntimeContext,
    config: ReviewerConfig,
    logger?: (message: string, details?: unknown) => void,
    providers?: EvidenceProvider[],
    askDecisions?: AskDecisionSource,
  ) {
    super(createV1ReviewHost(ctx), config, logger, providers, askDecisions)
  }

  /** Accepts a raw OpenCode V1 event; only `permission.replied` has an effect. */
  handlePermissionReply(event: unknown): void {
    const resolution = extractPermissionReply(event)
    if (resolution !== undefined) this.notifyResolvedExternally(resolution)
  }
}

export type { ClientResponse, OpenCodeClientLike, RuntimeContext } from "./opencode/types.ts"
export { extractPermissionRequest } from "./opencode/event-normalizer.ts"
