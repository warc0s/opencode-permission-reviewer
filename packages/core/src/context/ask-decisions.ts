import type { AskDecision } from "../types.ts"
import { redactSecrets } from "../redact.ts"

/**
 * Harness-neutral store of user answers to agent ask dialogs, exposed as
 * compact, session-scoped authorization evidence for the reviewer prompt.
 *
 * Harness adapters translate their own question events into the three facts
 * below (`asked`, `answered`, `dismissed`); this module never sees a host event
 * shape. The OpenCode V1 event parser lives in
 * ../opencode/v1/ask-decision-events.ts and the V2 form translator in
 * ../opencode/v2/event-codec.ts.
 *
 * The store is enrichment-only — ask facts never trigger, supersede, or
 * enforce anything — and it is total (malformed facts are dropped, never
 * thrown, even from untyped callers).
 *
 * Robustness rules:
 * - One logical ask = one record, keyed by the per-ask request ID. Repeated
 *   asks for the same ID upsert into the same pending entry, and a replayed
 *   answer or dismissal is ignored.
 * - An answer or dismissal without a matching pending ask is dropped (the
 *   question text is unknowable after the fact).
 * - Pending asks expire (TTL) so a very late answer cannot pair with a stale
 *   question from another context.
 * - Resolved decisions are FIFO-bounded globally; the per-review limit is
 *   applied at query time, not storage time.
 * - Question and answer text is redacted before storage; a credential pasted
 *   as a custom answer must never land in the store, prompt, or audit.
 */

/** Marker recorded when the user dismisses an ask without answering. */
export const DISMISSED_ANSWER = "Dismissed by user"

/** Word recorded for sub-questions the user left unanswered. */
const UNANSWERED = "Unanswered"

const MAX_PENDING = 128
const MAX_RESOLVED = 500
const PENDING_TTL_MS = 30 * 60 * 1000

const QUESTION_MAX_CHARS = 160
const ANSWER_MAX_CHARS = 120

type Logger = (message: string, details?: unknown) => void

interface PendingAsk {
  sessionID: string
  questions: string[]
  askedAt: number
}

interface ResolvedDecision extends AskDecision {
  requestID: string
  sessionID: string
}

/** What the evidence assembler consumes: a bounded, lineage-scoped query. */
export interface AskDecisionSource {
  recentFor(sessionIDs: string[], limit?: number): AskDecision[]
}

/** A question dialog was opened in `sessionID`. `questions` are raw texts. */
export interface AskedFact {
  requestID: string
  sessionID: string
  questions: readonly string[]
}

/**
 * The user answered ask `requestID`. `answers[i]` holds the raw labels selected
 * for question `i` (empty = unanswered); slots are paired with the asked
 * questions positionally.
 */
export interface AnsweredFact {
  requestID: string
  answers: ReadonlyArray<readonly string[]>
}

/** The user dismissed ask `requestID` without answering. */
export interface DismissedFact {
  requestID: string
}

function sanitizeText(value: string, max: number): string | undefined {
  const text = value.trim()
  if (!text) return undefined
  // Collapse internal whitespace so a crafted question or answer can never
  // inject line breaks into the one-line-per-decision evidence rendering.
  const flat = text.replace(/\s+/g, " ")
  const redacted = redactSecrets(flat)
  return redacted.length <= max ? redacted : redacted.slice(0, max)
}

export class AskDecisionStore implements AskDecisionSource {
  private readonly pending = new Map<string, PendingAsk>()
  private readonly resolved = new Map<string, ResolvedDecision>()
  private readonly log: Logger
  private readonly now: () => number

  constructor(logger?: Logger, now: () => number = () => Date.now()) {
    this.log = logger ?? (() => {})
    this.now = now
  }

  /** Record an opened ask. Dropped when no question carries usable text. */
  asked(fact: AskedFact): void {
    if (typeof fact.requestID !== "string" || typeof fact.sessionID !== "string") return
    if (!Array.isArray(fact.questions)) return
    const questions: string[] = []
    for (const raw of fact.questions as readonly unknown[]) {
      if (typeof raw !== "string") continue
      const text = sanitizeText(raw, QUESTION_MAX_CHARS)
      if (text !== undefined) questions.push(text)
    }
    if (questions.length === 0) return
    // A late duplicate ask for an already-resolved request is a replay.
    if (this.resolved.has(fact.requestID)) return
    this.prunePending()
    this.pending.set(fact.requestID, {
      sessionID: fact.sessionID,
      questions,
      askedAt: this.now(),
    })
  }

  /** Resolve a pending ask with the user's answers. Dropped without slots. */
  answered(fact: AnsweredFact): void {
    if (typeof fact.requestID !== "string" || !Array.isArray(fact.answers)) return
    const perQuestion: string[] = []
    for (const raw of fact.answers as readonly unknown[]) {
      // Total against untyped callers: non-list slots and non-text labels are
      // dropped, exactly as a malformed host event would be.
      if (!Array.isArray(raw)) continue
      const labels = raw.filter((label): label is string => typeof label === "string")
      perQuestion.push(
        labels.length === 0
          ? UNANSWERED
          : (sanitizeText(labels.join(", "), ANSWER_MAX_CHARS) ?? UNANSWERED),
      )
    }
    if (perQuestion.length === 0) return
    const pending = this.takePending(fact.requestID)
    if (pending === undefined) return
    this.store(fact.requestID, pending.sessionID, {
      at: this.now(),
      question: pending.questions.join(" | "),
      // Clamp to the asked questions: missing slots are unanswered, and
      // extra slots in a malformed fact are orphan noise.
      answer: pending.questions.map((_, index) => perQuestion[index] ?? UNANSWERED).join(" | "),
    })
    this.log("ask decision captured", {
      requestID: fact.requestID,
      sessionID: pending.sessionID,
    })
  }

  /** Resolve a pending ask as dismissed by the user. */
  dismissed(fact: DismissedFact): void {
    if (typeof fact.requestID !== "string") return
    const pending = this.takePending(fact.requestID)
    if (pending === undefined) return
    this.store(fact.requestID, pending.sessionID, {
      at: this.now(),
      question: pending.questions.join(" | "),
      answer: DISMISSED_ANSWER,
    })
    this.log("ask dismissed by user", {
      requestID: fact.requestID,
      sessionID: pending.sessionID,
    })
  }

  /**
   * Decisions visible to a review running in `sessionIDs` (the requesting
   * session plus its resolved ancestors), oldest first, bounded to the most
   * recent `limit`. Sibling and unrelated sessions are never visible.
   */
  recentFor(sessionIDs: string[], limit = 6): AskDecision[] {
    if (sessionIDs.length === 0 || limit <= 0) return []
    const scope = new Set(sessionIDs)
    const visible = [...this.resolved.values()]
      .filter((decision) => scope.has(decision.sessionID))
      .sort((a, b) => a.at - b.at)
    // `slice(-limit)` would return everything for limit 0; guarded above.
    return visible.slice(-limit).map((decision) => ({
      at: decision.at,
      question: decision.question,
      answer: decision.answer,
    }))
  }

  /** Observed-but-unresolved asks (diagnostics only). */
  pendingCount(): number {
    return this.pending.size
  }

  /** Resolved decisions retained (diagnostics only). */
  resolvedCount(): number {
    return this.resolved.size
  }

  private takePending(requestID: string): PendingAsk | undefined {
    // Answers and dismissals must not pair with an expired ask, even when no
    // new ask arrived to trigger the routine pruning.
    this.pruneExpired()
    const pending = this.pending.get(requestID)
    if (pending !== undefined) this.pending.delete(requestID)
    return pending
  }

  private store(requestID: string, sessionID: string, decision: AskDecision): void {
    this.resolved.set(requestID, { ...decision, requestID, sessionID })
    while (this.resolved.size > MAX_RESOLVED) {
      const oldest = this.resolved.keys().next().value
      if (oldest === undefined) break
      this.resolved.delete(oldest)
    }
  }

  /** Enforce the pending cap and TTL. Map iteration order is insertion
   *  order, so `keys().next()` is the oldest entry. */
  private prunePending(): void {
    this.pruneExpired()
    while (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value
      if (oldest === undefined) break
      this.pending.delete(oldest)
    }
  }

  private pruneExpired(): void {
    const cutoff = this.now() - PENDING_TTL_MS
    for (const [id, entry] of this.pending) {
      if (entry.askedAt < cutoff) this.pending.delete(id)
    }
  }
}
