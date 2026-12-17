import type { PermissionRequest } from "../types.ts"
import { codePayload } from "./code-payload.ts"

/**
 * What a permission request runs, for the static checks, each entry to be read
 * on its own: the explicit `command` metadata (set by the bash tool) and the
 * code a code-execution tool runs, as the command line that would run it.
 * Empty when the request names neither.
 */
export function requestedCommands(request: PermissionRequest): string[] {
  const stated = request.metadata.command
  const code = codePayload(request.metadata.toolInput)
  if (code === undefined) return typeof stated === "string" ? [stated] : []
  // A blank command, or the code itself under that name, adds nothing.
  if (
    typeof stated !== "string" ||
    stated.trim() === "" ||
    stated === code.code ||
    stated === code.command
  )
    return [code.command]
  return [stated, code.command]
}

/**
 * Recover the shell command a permission request is about. Prefer what the
 * request runs and fall back to the patterns joined as separate commands so
 * analyzers still see the tokens.
 */
export function sourceCommand(request: PermissionRequest): string {
  const command = requestedCommands(request).join("\n")
  return command.trim() ? command : request.patterns.join(" ; ")
}
