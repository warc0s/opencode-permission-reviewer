import type { ReviewExecutionResult } from "@permission-reviewer/core/types.ts"

/**
 * agy PreToolUse decisions:
 * - `auto_approve` approves where the default policy would ask (explicit user
 *   rules still apply);
 * - `deny` blocks the call and the reason reaches the agent;
 * - `force_ask` always asks the user, ignoring stored grants;
 * - `ask` and `allow` defer to agy's own policy: a call that policy already
 *   permits (a stored "Always Allow", or a command Auto mode considers safe)
 *   runs without any prompt.
 *
 * The reviewer emits only the first three. An escalation means the reviewer
 * could not approve the call, so it must reach a human: `ask` would let agy
 * run it unprompted (verified against agy 1.5.21), which makes it unusable as
 * the escalation answer. `allow` would NOT approve anything, so it is never
 * used to mean "approved".
 */
export type HookDecisionKind = "auto_approve" | "deny" | "force_ask"

export interface HookDecision {
  decision: HookDecisionKind
  reason: string
}

const MAX_REASON_CHARS = 2_000
const PREFIX = "Permission reviewer: "

/** Map a review result to the hook decision: allow → auto_approve, deny → deny,
 *  escalate → force_ask (a human decides). */
export function encodeDecision(
  result: Pick<ReviewExecutionResult, "kind" | "reason">,
): HookDecision {
  const decision: HookDecisionKind =
    result.kind === "allow" ? "auto_approve" : result.kind === "deny" ? "deny" : "force_ask"
  return { decision, reason: boundReason(result.reason) }
}

/** Serialized decision: exactly one JSON object, newline-terminated. */
export function serializeDecision(decision: HookDecision): string {
  return `${JSON.stringify({ decision: decision.decision, reason: decision.reason })}\n`
}

/** Last-resort decision for paths that cannot consult the configuration (the
 *  process watchdog). Blocking is the only answer that is safe without it. */
export function emergencyDecision(reason: string): HookDecision {
  return { decision: "deny", reason: boundReason(reason) }
}

function boundReason(reason: string): string {
  const flat = `${PREFIX}${reason}`.replace(/[\r\n]+/g, " ").trim()
  return flat.length <= MAX_REASON_CHARS ? flat : `${flat.slice(0, MAX_REASON_CHARS - 1)}…`
}
