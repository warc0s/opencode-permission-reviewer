import { realpath, stat } from "node:fs/promises"
import { resolve } from "node:path"
import type { PermissionRequest } from "../types.ts"

/** The directory a shell call names as its workdir. A relative workdir resolves
 *  against the session directory, as the host does. Undefined when the value is
 *  not a usable path; the session directory when the call names none. */
export function statedShellWorkdir(
  request: PermissionRequest,
  directory: string,
): string | undefined {
  const input = request.metadata.toolInput
  if (typeof input !== "object" || input === null || Array.isArray(input)) return directory
  const workdir = (input as Record<string, unknown>).workdir
  if (workdir === undefined || (typeof workdir === "string" && workdir.trim() === ""))
    return directory
  if (typeof workdir !== "string" || workdir.includes("\0")) return
  const resolved = resolve(directory, workdir)
  return resolved === resolve(directory) ? directory : resolved
}

/** The directory the host runs the shell command in. A workdir other than the
 *  session directory is followed to its real path, because the process starts
 *  there physically. A workdir that is not an existing directory is undefined,
 *  so files of another directory are never reported as the command's own. */
export async function shellWorkdir(
  request: PermissionRequest,
  directory: string,
): Promise<string | undefined> {
  const stated = statedShellWorkdir(request, directory)
  if (stated === undefined || stated === directory) return stated
  try {
    const real = await realpath(stated)
    return (await stat(real)).isDirectory() ? real : undefined
  } catch {
    return
  }
}
