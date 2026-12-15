import type { Plugin } from "@opencode-ai/plugin"
import { loadResolvedConfig } from "./config/loader.ts"
import { ApprovalReviewerRuntime } from "./runtime.ts"
import { extractPermissionRequest } from "./opencode/event-normalizer.ts"
import { createV1Adapter } from "./opencode/v1-adapter.ts"
import { AskDecisionRegistry } from "./context/ask-decisions.ts"
import type { RuntimeContext } from "./opencode/types.ts"
import { createAuditWriter } from "./audit.ts"
import { setup } from "./opencode/v2/server.ts"
import { withTimeout } from "./opencode/transport.ts"
import { assertV1HostVersion } from "./opencode/host-guard.ts"

export const server: Plugin = async (input, options) => {
  // V1 does not report whether plugin options came from global or project
  // config. Treat that unknown provenance like V2: inline values may tighten
  // policy, but only the dedicated global file may select the reviewer or
  // relax trusted restrictions.
  const config = loadResolvedConfig(options, input.directory, "unknown")
  // The V1 `config` hook receives the resolved host config; capture it so the
  // generic System One credential resolver can read provider options when the
  // client's config surfaces are unavailable.
  const capturedConfig: { value?: unknown } = {}
  const debugLogger = (message: string, details?: unknown) => {
    console.error(`[opencode-permission-reviewer] ${message}`, details ?? "")
  }
  const logger = config.debug ? debugLogger : undefined
  // Audit-write failures stay visible even without debug: the audit trail is
  // the traceability guarantee, and silently losing records hides it.
  const writeAudit = createAuditWriter(config, config.debug ? logger : debugLogger)
  const raw = (
    input.client as unknown as {
      _client?: {
        get?(options: {
          url: string
          signal: AbortSignal
        }): Promise<{ data?: { version?: string } }>
      }
    }
  )._client
  const hostVersion = raw?.get
    ? await withTimeout(raw.get({ url: "/global/health", signal: AbortSignal.timeout(2000) }), 2000)
        .then((response) => response.data?.version)
        .catch(() => undefined)
    : undefined
  try {
    assertV1HostVersion(hostVersion)
  } catch (error) {
    // Log even without debug: the host may only record a generic load failure.
    debugLogger((error as Error).message)
    throw error
  }
  const ctx: RuntimeContext = {
    ...(hostVersion ? { hostVersion } : {}),
    ...createV1Adapter(
      {
        client: input.client,
        directory: input.directory,
        worktree: input.worktree,
      },
      logger,
      () => capturedConfig.value,
    ),
    ...(writeAudit === undefined ? {} : { writeAudit }),
  }
  // Ask-decision capture runs only when enabled; the registry is the sole
  // consumer of question events and never affects permission handling.
  const askDecisions = config.askDecisions ? new AskDecisionRegistry(logger) : undefined
  const runtime = new ApprovalReviewerRuntime(ctx, config, logger, undefined, askDecisions)
  return {
    event: async ({ event }) => {
      // Observe synchronously first: reviews started by later events must see
      // ask decisions captured by this one. The observer is total.
      askDecisions?.observe(event)
      runtime.handlePermissionReply(event)
      const request = extractPermissionRequest(event)
      if (!request) return
      runtime.handle(request)
    },
    // Capture the resolved host config for generic System One credential
    // resolution. The hook is additive and does not change host behavior.
    config: async (hostConfig) => {
      capturedConfig.value = hostConfig
    },
    // Approvals no longer annotate tool results. `annotateToolResult` remains
    // exported as a deprecated no-op for external callers; the host hook is
    // omitted so it is not invoked after every tool execution for no effect.
    dispose: async () => {
      await runtime.dispose()
    },
  }
}

const module = {
  id: "opencode-permission-reviewer",
  server,
  setup,
}

export default module
export { ApprovalReviewerRuntime } from "./runtime.ts"
export { extractPermissionRequest } from "./opencode/event-normalizer.ts"
export { resolveConfig } from "./config.ts"
export { loadResolvedConfig } from "./config/loader.ts"
export { parseDecision, enforceDecision, DECISION_SCHEMA } from "./decision.ts"
export { applyEscalationDisposition, resolveEscalationDisposition } from "./escalation.ts"
export { emergencyBrakeReason } from "./emergency-brake.ts"
export { redactSecrets } from "./redact.ts"
export { createUiStatus, decodeUiStatus, encodeUiStatus, permissionAction } from "./ui-protocol.ts"
export { ReviewUiState } from "./ui-state.ts"
export { createAuditWriter, DEFAULT_AUDIT_PATH } from "./audit.ts"
export { enrichSshEvidence } from "./ssh-evidence.ts"
export { enrichLocalScriptEvidence } from "./local-script-evidence.ts"
export { enrichGitEvidence } from "./git-evidence.ts"
export { AskDecisionRegistry, DISMISSED_ANSWER } from "./context/ask-decisions.ts"
export type * from "./types.ts"
