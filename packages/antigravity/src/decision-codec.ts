import { redactSecrets } from "@permission-reviewer/core/redact.ts"
import type { ReviewExecutionResult } from "@permission-reviewer/core/types.ts"
import { PASSTHROUGH_TOOLS } from "./tool-coverage.ts"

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
 * A review emits only the first three. An escalation means the reviewer
 * could not approve the call, so it must reach a human: `ask` would let agy
 * run it unprompted (verified against agy 1.5.21), which makes it unusable as
 * the escalation answer.
 */
export type ReviewDecisionKind = "auto_approve" | "deny" | "force_ask"

/**
 * agy's `allow`, used for one thing only: handing a read-only tool from
 * PASSTHROUGH_TOOLS back to agy without a review. It is NEVER an approval (it
 * approves nothing, agy's policy still applies) and NEVER an escalation (it
 * does not reach a human). Only `passthroughDecision` produces it.
 */
export type PassthroughDecisionKind = "allow"

export type HookDecisionKind = ReviewDecisionKind | PassthroughDecisionKind

export interface HookDecision {
  decision: HookDecisionKind
  reason: string
}

export interface ReviewHookDecision extends HookDecision {
  decision: ReviewDecisionKind
}

const MAX_REASON_CHARS = 2_000
const PREFIX = "Permission reviewer: "

/** Map a review result to the hook decision: allow → auto_approve, deny → deny,
 *  escalate → force_ask (a human decides). */
export function encodeDecision(
  result: Pick<ReviewExecutionResult, "kind" | "reason">,
): ReviewHookDecision {
  const decision: ReviewDecisionKind =
    result.kind === "allow" ? "auto_approve" : result.kind === "deny" ? "deny" : "force_ask"
  return { decision, reason: boundReason(result.reason) }
}

/** The passthrough answer for a read-only tool, by exact name; undefined for
 *  every other tool (those are reviewed). */
export function passthroughDecision(toolName: string): HookDecision | undefined {
  if (!PASSTHROUGH_TOOLS.has(toolName)) return undefined
  return {
    decision: "allow",
    reason: boundReason(`${toolName} is read-only; left to Antigravity's own policy.`),
  }
}

/** Serialized decision: exactly one JSON object, newline-terminated. */
export function serializeDecision(decision: HookDecision): string {
  return `${JSON.stringify({ decision: decision.decision, reason: decision.reason })}\n`
}

/** Last-resort decision for paths that cannot consult the configuration (the
 *  process watchdog). Blocking is the only answer that is safe without it. */
export function emergencyDecision(reason: string): ReviewHookDecision {
  return { decision: "deny", reason: boundReason(reason) }
}

/** C0 and C1 controls, DEL, the Unicode line/paragraph separators and the
 *  bidi marks and overrides: none may reach the terminal of the human reading
 *  the reason (part of it can be text the agent chose, such as a Cwd). */
const UNSAFE_CHARS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g

function boundReason(reason: string): string {
  const flat = redactSecrets(`${PREFIX}${reason}`)
    .replace(UNSAFE_CHARS, " ")
    .replace(/ {2,}/g, " ")
    .trim()
  return flat.length <= MAX_REASON_CHARS ? flat : `${flat.slice(0, MAX_REASON_CHARS - 1)}…`
}
