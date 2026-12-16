import type { MessageWithParts, PermissionRequest } from "../types.ts"

/** The tool call behind a request, as the session transcript records it. */
export interface RequestingCall {
  tool: string
  input: Record<string, unknown>
}

/** The tool call that raised the request. Undefined until its input is complete. */
export function requestingCall(
  request: PermissionRequest,
  messages: MessageWithParts[],
): RequestingCall | undefined {
  const source = request.tool
  if (!source?.messageID || !source.callID) return
  const part = messages
    .find((message) => message.info.id === source.messageID)
    ?.parts.find((item) => item.type === "tool" && item.callID === source.callID)
  const state = part?.state as { status?: unknown; input?: unknown } | undefined
  if (typeof part?.tool !== "string" || state?.status === "pending") return
  if (typeof state?.input !== "object" || state.input === null) return
  return { tool: part.tool, input: state.input as Record<string, unknown> }
}

/** V1 asks about a shell command without saying where it runs. */
export function withCallWorkdir(
  request: PermissionRequest,
  call: RequestingCall | undefined,
): PermissionRequest {
  const workdir = call?.input.workdir
  if (request.permission !== "bash" || workdir === undefined) return request
  if (request.metadata.toolInput !== undefined) return request
  return { ...request, metadata: { ...request.metadata, toolInput: { workdir } } }
}
