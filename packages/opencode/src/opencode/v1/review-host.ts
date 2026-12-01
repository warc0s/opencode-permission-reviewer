import packageInfo from "../../../package.json"
import type { ReviewHost } from "@permission-reviewer/core/core/ports.ts"
import type { ReviewAuditRecord } from "@permission-reviewer/core/types.ts"
import type { ReviewUiStatus } from "@permission-reviewer/core/ui-protocol.ts"
import type { RuntimeContext } from "../types.ts"
import { isAlreadyResolvedError } from "../transport.ts"
import { createV1ReviewerBackend } from "./backend-factory.ts"
import { createV1ContextReader } from "./context-reader.ts"

/**
 * Expose a V1 {@link RuntimeContext} through the host-neutral review ports.
 * Every field is read at call time: callers (and tests) may swap context
 * members after the coordinator was built.
 */
export function createV1ReviewHost(ctx: RuntimeContext): ReviewHost {
  return {
    harness: "v1",
    pluginVersion: packageInfo.version,
    get hostVersion() {
      return ctx.hostVersion
    },
    get directory() {
      return ctx.directory
    },
    get worktree() {
      return ctx.worktree
    },
    replyToPermission: ({ requestID, reply, message, directory }) =>
      ctx.permissionReply({
        path: { requestID },
        body: { reply, ...(message === undefined ? {} : { message }) },
        query: { directory },
      }),
    isAlreadyResolved: isAlreadyResolvedError,
    get publishUiStatus() {
      if (!ctx.publishUiStatus) return undefined
      return (status: ReviewUiStatus) => ctx.publishUiStatus!(status)
    },
    get writeAudit() {
      if (!ctx.writeAudit) return undefined
      return (record: ReviewAuditRecord) => ctx.writeAudit!(record)
    },
    contextReader: (signal) => createV1ContextReader(ctx.client, signal),
    createReviewBackend: (config, hooks) =>
      createV1ReviewerBackend(ctx, config, hooks.log, hooks.recordReviewerMs),
  }
}
