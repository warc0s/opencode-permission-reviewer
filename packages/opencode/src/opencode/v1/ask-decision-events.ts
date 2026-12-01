import {
  AskDecisionStore,
  type AnsweredFact,
  type AskDecisionSource,
  type AskedFact,
  type DismissedFact,
} from "@permission-reviewer/core/context/ask-decisions.ts"
import type { AskDecision } from "@permission-reviewer/core/types.ts"

/**
 * OpenCode V1 question events → neutral ask facts.
 *
 * The V1 host runs the `question` tool through a dedicated service
 * (`question.asked` / `question.replied` / `question.rejected`, plus their
 * `question.v2.*` spellings) that never touches the permission pipeline, so
 * these decisions are invisible to a permission-only observer. This module
 * only recognizes those event shapes; storage, redaction, pairing, TTL and
 * bounds live in the harness-neutral {@link AskDecisionStore}.
 */

export type AskDecisionEvent =
  | { kind: "asked"; fact: AskedFact }
  | { kind: "answered"; fact: AnsweredFact }
  | { kind: "dismissed"; fact: DismissedFact }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** Normalize a `question.(v2.)asked` payload into raw question texts. */
function parseAsked(properties: unknown): AskedFact | undefined {
  if (!isObject(properties)) return
  if (typeof properties.id !== "string" || typeof properties.sessionID !== "string") return
  if (!Array.isArray(properties.questions)) return
  const questions: string[] = []
  for (const raw of properties.questions) {
    if (!isObject(raw) || typeof raw.question !== "string") continue
    questions.push(raw.question)
  }
  return { requestID: properties.id, sessionID: properties.sessionID, questions }
}

/** Normalize a `question.(v2.)replied` payload into per-question label lists.
 *  Non-array slots are dropped and non-string labels filtered out. */
function parseReply(properties: unknown): AnsweredFact | undefined {
  if (!isObject(properties)) return
  if (typeof properties.requestID !== "string") return
  if (!Array.isArray(properties.answers)) return
  const answers: string[][] = []
  for (const raw of properties.answers) {
    if (!Array.isArray(raw)) continue
    answers.push(raw.filter((label): label is string => typeof label === "string"))
  }
  return { requestID: properties.requestID, answers }
}

function parseReplyTarget(properties: unknown): DismissedFact | undefined {
  if (!isObject(properties)) return
  return typeof properties.requestID === "string" ? { requestID: properties.requestID } : undefined
}

/** Translate one raw V1 event into an ask fact. Total: never throws. */
export function parseAskDecisionEvent(event: unknown): AskDecisionEvent | undefined {
  if (!isObject(event)) return
  switch (event.type) {
    case "question.asked":
    case "question.v2.asked": {
      const fact = parseAsked(event.properties)
      return fact === undefined ? undefined : { kind: "asked", fact }
    }
    case "question.replied":
    case "question.v2.replied": {
      const fact = parseReply(event.properties)
      return fact === undefined ? undefined : { kind: "answered", fact }
    }
    case "question.rejected":
    case "question.v2.rejected": {
      const fact = parseReplyTarget(event.properties)
      return fact === undefined ? undefined : { kind: "dismissed", fact }
    }
    default:
      return
  }
}

/** Apply a parsed fact to a neutral store. */
export function applyAskDecisionEvent(store: AskDecisionStore, parsed: AskDecisionEvent): void {
  switch (parsed.kind) {
    case "asked":
      store.asked(parsed.fact)
      return
    case "answered":
      store.answered(parsed.fact)
      return
    case "dismissed":
      store.dismissed(parsed.fact)
      return
  }
}

/**
 * V1 event-stream capture: feeds raw OpenCode events into a neutral
 * {@link AskDecisionStore}. Kept under its historical name and constructor
 * signature for existing consumers.
 */
export class AskDecisionRegistry implements AskDecisionSource {
  private readonly store: AskDecisionStore

  constructor(logger?: (message: string, details?: unknown) => void, now?: () => number) {
    this.store = new AskDecisionStore(logger, now)
  }

  /**
   * Observe one raw event. Total: never throws; anything malformed or
   * unrelated is dropped silently. Must be called synchronously from the event
   * hook so store mutations are visible to reviews started later.
   */
  observe(event: unknown): void {
    const parsed = parseAskDecisionEvent(event)
    if (parsed !== undefined) applyAskDecisionEvent(this.store, parsed)
  }

  recentFor(sessionIDs: string[], limit?: number): AskDecision[] {
    return this.store.recentFor(sessionIDs, limit)
  }

  pendingCount(): number {
    return this.store.pendingCount()
  }

  resolvedCount(): number {
    return this.store.resolvedCount()
  }
}

export { DISMISSED_ANSWER } from "@permission-reviewer/core/context/ask-decisions.ts"
