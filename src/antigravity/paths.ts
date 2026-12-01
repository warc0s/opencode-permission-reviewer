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

/** Repository hook registrations (agy runs them with this folder as cwd). */
export function projectHooksPath(directory: string): string {
  return join(directory, ".agents", "hooks.json")
}
