import { join } from "node:path"

/** Key under which the reviewer registers its hook group in agy's hooks.json. */
export const HOOK_REGISTRATION_KEY = "permission-reviewer"

/** agy's per-user data directory (conversations, artifacts, transcripts). */
export function antigravityDataDir(home: string): string {
  return join(home, ".gemini", "antigravity-cli")
}

/** Parent of every conversation directory (`brain/<conversationId>/…`). */
export function antigravityBrainDir(home: string): string {
  return join(antigravityDataDir(home), "brain")
}

/** User-wide hook registrations. */
export function globalHooksPath(home: string): string {
  return join(home, ".gemini", "config", "hooks.json")
}

/** Repository hook registrations (agy runs them with this folder as cwd).
 *  The location `init --project` manages. */
export function projectHooksPath(directory: string): string {
  return join(directory, ".agents", "hooks.json")
}

/** Every folder name agy reads project hooks from; the first is the one
 *  `init` writes, the others are still honored by agy. */
export const PROJECT_HOOK_DIRS = [".agents", ".agent", "_agents", "_agent"] as const

/** hooks.json in each of the folders agy reads in `directory`. */
export function projectHooksPaths(directory: string): string[] {
  return PROJECT_HOOK_DIRS.map((folder) => join(directory, folder, "hooks.json"))
}
