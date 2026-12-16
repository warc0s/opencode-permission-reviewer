import { homedir } from "node:os"
import { basename, isAbsolute, resolve } from "node:path"
import { localExecutableCommand } from "./evidence/local-command.ts"
import type { PermissionRequest } from "./types.ts"
import { executedScripts } from "./evidence/interpreter-scripts.ts"
import { boundedEvidenceJson } from "./evidence/serialize.ts"
import {
  analyzeScriptContent,
  includeEvidenceFile,
  requestCommandSegments,
  type FileEvidence,
} from "./ssh-evidence.ts"

export interface LocalScriptEnrichmentResult {
  text: string
  /** Some script is shown only in part. */
  truncated?: boolean
}

function recordFor(interpreter: string, path: string, file: FileEvidence): Record<string, unknown> {
  return {
    kind: "local_script",
    interpreter,
    path,
    status: file.status,
    ...(file.reason === undefined ? {} : { reason: file.reason }),
    ...(file.size === undefined ? {} : { size: file.size }),
    ...(file.includedBytes === undefined ? {} : { includedBytes: file.includedBytes }),
    ...(file.includedSha256 === undefined ? {} : { includedSha256: file.includedSha256 }),
    ...(file.content === undefined
      ? {}
      : {
          signals: analyzeScriptContent(file.content),
          content: file.content,
        }),
  }
}

export async function enrichLocalScriptEvidence(
  request: PermissionRequest,
  directory: string,
  worktree: string,
  maxChars: number,
): Promise<LocalScriptEnrichmentResult> {
  if (request.permission !== "bash") return { text: "" }
  const segments = await requestCommandSegments(request, directory)
  const records: Array<Record<string, unknown>> = []
  const seen = new Set<string>()

  for (const segment of segments) {
    const command = localExecutableCommand(segment.tokens)?.tokens
    if (!command) continue
    const interpreter = basename(command[0] ?? "")
    for (const script of executedScripts(command, interpreter)) {
      const path = script.replace(/^~(?=\/)/, homedir)
      const base = isAbsolute(path) ? directory : segment.directory
      const key = base === undefined ? `unresolved:${path}` : resolve(base, path)
      if (seen.has(key)) continue
      seen.add(key)
      const file: FileEvidence =
        base === undefined
          ? {
              source: "file",
              path,
              status: "unavailable",
              reason: segment.directoryReason ?? "working directory is unresolved",
            }
          : await includeEvidenceFile(path, base, directory, worktree, maxChars)
      records.push(recordFor(interpreter, file.path, file))
    }
  }

  if (records.length === 0) return { text: "" }
  const { text, truncated } = boundedEvidenceJson(
    records,
    records,
    maxChars,
    "local_script_enrichment",
  )
  return {
    text: `LOCAL_SCRIPT_ANALYSIS\n${text}`,
    truncated: truncated || records.some((record) => record.status === "truncated"),
  }
}
