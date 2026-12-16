import { chmod, lstat, mkdir } from "node:fs/promises"
import { expandHome } from "../audit.ts"

/**
 * Create a directory only the current user can write to, and return its path.
 * The host also applies config found in the parents of a location, so reviewer
 * locations must never sit under a shared directory such as `/tmp`, where
 * anyone could plant an `opencode.json` that redirects or extends them.
 */
export async function ensurePrivateDirectory(base: string): Promise<string> {
  const directory = expandHome(base)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory())
    throw new Error("reviewer isolation path is not a directory")
  await chmod(directory, 0o700)
  return directory
}
