import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import type { NormalizedReviewRequest } from "../../core/contracts.ts"
import { codePayload } from "../../evidence/code-payload.ts"

type PermissionInput = Pick<
  PermissionEvaluation,
  "action" | "resources" | "metadata" | "source" | "effect"
> & { sessionID: string; agent?: string }

export function normalizeV2Permission(
  input: PermissionInput,
  scope: { reviewID: string; generation: string; directory: string; hostVersion: string },
  actionInput?: unknown,
): NormalizedReviewRequest {
  const permission =
    input.action === "shell" ? "bash" : input.action === "subagent" ? "task" : input.action
  const metadata = structuredClone(input.metadata ?? {})
  // Preserve the host hint as evidence, never as a trusted profile override.
  delete metadata.hostAgent
  if (input.agent !== undefined) metadata.hostAgent = input.agent
  const exactInput =
    typeof actionInput === "object" && actionInput !== null && !Array.isArray(actionInput)
      ? (structuredClone(actionInput) as Record<string, unknown>)
      : undefined
  if (exactInput) {
    metadata.toolInput = exactInput
    if (permission === "bash" && typeof exactInput.command === "string")
      metadata.command = exactInput.command
  }
  // A code-execution tool the host classifies as shell runs `{ code, language }`.
  const code = permission === "bash" ? codePayload(exactInput) : undefined
  const stated =
    typeof metadata.command === "string" && metadata.command.trim() ? metadata.command : undefined
  // Code that is not text, or a command beside different code, leaves unclear
  // what runs.
  const opaqueCode = exactInput?.code != null && typeof exactInput.code !== "string"
  const otherCommand =
    code !== undefined &&
    ((exactInput?.command != null && typeof exactInput.command !== "string") ||
      (stated !== undefined && stated !== code.code))
  const unclear = permission === "bash" && (opaqueCode || otherCommand)
  if (code !== undefined && !unclear) {
    // Shell code is the command; other code is shown as itself, in toolInput.
    if (code.kind === "shell") metadata.command = code.code
    else delete metadata.command
  }
  // A permission resource is a matching constraint, never the command itself.
  // Code in another known language is complete as the exact input shows it;
  // the static checks read it as the inline-code command that would run it.
  const actionEvidenceComplete =
    permission !== "bash"
      ? exactInput !== undefined
      : unclear
        ? false
        : code === undefined
          ? stated !== undefined
          : code.kind !== "unknown"
  return {
    ...scope,
    host: "v2",
    nativeAction: input.action,
    actionEvidenceComplete,
    request: {
      id: scope.reviewID,
      sessionID: input.sessionID,
      permission,
      patterns: [...input.resources],
      metadata,
      always: [],
      ...(input.source === undefined
        ? {}
        : {
            tool: { messageID: input.source.messageID, callID: input.source.id },
          }),
    },
  }
}
