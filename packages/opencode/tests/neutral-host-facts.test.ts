import { describe, expect, test } from "bun:test"
import {
  AskDecisionStore,
  DISMISSED_ANSWER,
} from "@permission-reviewer/core/context/ask-decisions.ts"
import { extractPermissionReply } from "../src/opencode/event-normalizer.ts"
import { parseAskDecisionEvent } from "../src/opencode/v1/ask-decision-events.ts"
import { decision, MockClient, request, runtime } from "./helpers.ts"

const SYNTHETIC_TOKEN = "sk-" + "syntheticcredential1234567890abcdef"

describe("AskDecisionStore (harness-neutral)", () => {
  test("pairs asked → answered facts and scopes them by session", () => {
    const store = new AskDecisionStore()
    store.asked({ requestID: "q1", sessionID: "ses_a", questions: ["Run tests?", "Push?"] })
    store.answered({ requestID: "q1", answers: [["Yes"], []] })
    expect(
      store.recentFor(["ses_a"]).map(({ question, answer }) => ({ question, answer })),
    ).toEqual([{ question: "Run tests? | Push?", answer: "Yes | Unanswered" }])
    expect(store.recentFor(["ses_b"])).toEqual([])
    expect(store.pendingCount()).toBe(0)
    expect(store.resolvedCount()).toBe(1)
  })

  test("dismissal records the dismissed marker; replays are ignored", () => {
    const store = new AskDecisionStore()
    store.asked({ requestID: "q1", sessionID: "ses_a", questions: ["Deploy?"] })
    store.dismissed({ requestID: "q1" })
    store.answered({ requestID: "q1", answers: [["Yes"]] })
    store.asked({ requestID: "q1", sessionID: "ses_a", questions: ["Deploy?"] })
    expect(store.recentFor(["ses_a"]).map((d) => d.answer)).toEqual([DISMISSED_ANSWER])
    expect(store.pendingCount()).toBe(0)
  })

  test("redacts and flattens text, and drops asks with no usable question", () => {
    const store = new AskDecisionStore()
    store.asked({ requestID: "empty", sessionID: "ses_a", questions: ["   ", ""] })
    expect(store.pendingCount()).toBe(0)
    store.asked({ requestID: "q1", sessionID: "ses_a", questions: ["Use\nthis key?"] })
    store.answered({ requestID: "q1", answers: [[`token=${SYNTHETIC_TOKEN}`]] })
    const [only] = store.recentFor(["ses_a"])
    expect(only!.question).toBe("Use this key?")
    expect(only!.answer).not.toContain(SYNTHETIC_TOKEN)
  })

  test("an answer without slots leaves the ask pending", () => {
    const store = new AskDecisionStore()
    store.asked({ requestID: "q1", sessionID: "ses_a", questions: ["Run?"] })
    store.answered({ requestID: "q1", answers: [] })
    expect(store.pendingCount()).toBe(1)
    expect(store.resolvedCount()).toBe(0)
  })

  test("expired asks never pair with a late answer", () => {
    let clock = 1_000
    const store = new AskDecisionStore(undefined, () => clock)
    store.asked({ requestID: "q1", sessionID: "ses_a", questions: ["Run?"] })
    clock += 30 * 60 * 1000 + 1
    store.answered({ requestID: "q1", answers: [["Yes"]] })
    expect(store.recentFor(["ses_a"])).toEqual([])
  })

  test("is total against malformed facts from untyped callers", () => {
    const store = new AskDecisionStore()
    const loose = store as unknown as Record<string, (fact: unknown) => void>
    expect(() => {
      loose.asked!({ requestID: 1, sessionID: "ses_a", questions: ["Run?"] })
      loose.asked!({ requestID: "q1", sessionID: "ses_a", questions: "Run?" })
      loose.asked!({ requestID: "q2", sessionID: "ses_a", questions: [42, "Run?"] })
      loose.answered!({ requestID: "q2", answers: ["Yes", [7, "Yes"]] })
      loose.answered!({ requestID: 3, answers: [["Yes"]] })
      loose.dismissed!({ requestID: undefined })
    }).not.toThrow()
    expect(
      store.recentFor(["ses_a"]).map(({ question, answer }) => ({ question, answer })),
    ).toEqual([{ question: "Run?", answer: "Yes" }])
  })
})

describe("OpenCode V1 question-event parser", () => {
  test("maps both event spellings to neutral facts", () => {
    expect(
      parseAskDecisionEvent({
        type: "question.v2.asked",
        properties: { id: "q1", sessionID: "ses_a", questions: [{ question: "Run?" }, "bad"] },
      }),
    ).toEqual({
      kind: "asked",
      fact: { requestID: "q1", sessionID: "ses_a", questions: ["Run?"] },
    })
    expect(
      parseAskDecisionEvent({
        type: "question.replied",
        properties: { requestID: "q1", answers: [["Yes", 3], "bad"] },
      }),
    ).toEqual({ kind: "answered", fact: { requestID: "q1", answers: [["Yes"]] } })
    expect(
      parseAskDecisionEvent({ type: "question.rejected", properties: { requestID: "q1" } }),
    ).toEqual({ kind: "dismissed", fact: { requestID: "q1" } })
  })

  test("ignores unrelated or malformed events", () => {
    expect(parseAskDecisionEvent(undefined)).toBeUndefined()
    expect(parseAskDecisionEvent({ type: "permission.asked", properties: {} })).toBeUndefined()
    expect(
      parseAskDecisionEvent({ type: "question.asked", properties: { id: "q" } }),
    ).toBeUndefined()
    expect(parseAskDecisionEvent({ type: "question.rejected", properties: {} })).toBeUndefined()
  })
})

describe("external resolution", () => {
  test("extractPermissionReply keeps only well-formed permission.replied events", () => {
    expect(
      extractPermissionReply({
        type: "permission.replied",
        properties: { sessionID: "ses_a", requestID: "per_1", reply: "reject" },
      }),
    ).toEqual({ requestID: "per_1" })
    expect(
      extractPermissionReply({ type: "permission.replied", properties: { requestID: "per_1" } }),
    ).toBeUndefined()
    expect(
      extractPermissionReply({ type: "permission.replied", properties: { sessionID: "ses_a" } }),
    ).toBeUndefined()
    expect(
      extractPermissionReply({
        type: "permission.asked",
        properties: { sessionID: "ses_a", requestID: "per_1" },
      }),
    ).toBeUndefined()
    expect(extractPermissionReply(null)).toBeUndefined()
  })

  test("notifyResolvedExternally supersedes an in-flight review without replying", async () => {
    const client = new MockClient()
    const resolvers: Array<(value: { data: Record<string, unknown> }) => void> = []
    client.promptImpl = () =>
      new Promise((resolve) => {
        resolvers.push(resolve)
      })
    const harness = runtime(client)
    harness.runtime.handle(request())
    await new Promise((r) => setTimeout(r, 5))
    harness.runtime.notifyResolvedExternally({ requestID: "per_1" })
    for (const resolve of resolvers) resolve({ data: { info: { structured: decision("allow") } } })
    await harness.runtime.waitForIdle()
    expect(client.replies).toHaveLength(0)
    expect(client.uiStatuses.map((s) => s.phase)).toEqual(["reviewing"])
  })

  test("notifyResolvedExternally for an unknown request is a no-op", async () => {
    const client = new MockClient()
    const harness = runtime(client)
    harness.runtime.notifyResolvedExternally({ requestID: "other" })
    expect((await harness.runtime.process(request())).kind).toBe("allow")
    expect(client.replies).toHaveLength(1)
  })
})
