import { REVIEWER_SYSTEM_PROMPT } from "../policy.ts"
import type { HarnessProfile } from "../core/harness.ts"

// Kept out of policy.ts on purpose: that file (and the OpenCode prompt text) is
// pinned by the benchmark kit and versioned by REVIEWER_PROMPT_VERSION.
const OPENCODE_DENY_RULE = "Never convert an explicit OpenCode deny into allow."

/**
 * Reviewer system prompt for a harness. OpenCode (or an omitted harness) gets
 * `REVIEWER_SYSTEM_PROMPT` byte for byte; any other harness gets a derived
 * variant where only the host name in the deny rule changes. The variant
 * shares `REVIEWER_PROMPT_VERSION`; audit records tell the hosts apart through
 * `hostGeneration`.
 */
export function reviewerSystemPrompt(
  harness?: Pick<HarnessProfile, "family" | "displayName">,
): string {
  if (harness === undefined || harness.family === "opencode") return REVIEWER_SYSTEM_PROMPT
  return REVIEWER_SYSTEM_PROMPT.replace(
    OPENCODE_DENY_RULE,
    `Never convert an explicit ${harness.displayName} deny into allow.`,
  )
}
