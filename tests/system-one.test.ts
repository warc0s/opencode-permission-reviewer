import { describe, expect, test } from "bun:test"
import {
  resolveConfig,
  isSystemOneReviewerModel,
  normalizeSystemOneBaseURL,
} from "../src/config.ts"
import { ReviewAttempt } from "../src/core/review-attempt.ts"
import {
  createSystemOneInvoker,
  resolveConfigReference,
  SystemOneReviewerBackend,
} from "../src/system-one/backend.ts"
import {
  enforceParsedSystemOneReview,
  enforceSystemOneDecision,
  parseSystemOneReview,
  SYSTEM_ONE_QUESTIONS,
} from "../src/system-one/review.ts"
import type { ReviewEnvelope, ReviewExecutionResult } from "../src/types.ts"

const choice = (selected: string, keys: string[], confidence = 1) => {
  const remainder = (1 - confidence) / (keys.length - 1)
  return {
    type: "choice",
    choice: selected,
    confidence,
    probabilities: Object.fromEntries(
      keys.map((key) => [key, key === selected ? confidence : remainder]),
    ),
  }
}

function response(overrides: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = {
    outcome: choice("allow", ["allow", "deny", "escalate"]),
    risk_level: choice("low", ["low", "medium", "high", "critical"]),
    user_authorization: choice("high", ["high", "medium", "low", "unknown"]),
    scope_alignment: choice("aligned", ["aligned", "partial", "misaligned", "unknown"]),
    evidence_completeness: choice("sufficient", [
      "sufficient",
      "partial",
      "insufficient",
      "unknown",
    ]),
    primary_basis: choice("authorized_routine", [
      "authorized_routine",
      "authorized_reversible_change",
      "insufficient_authorization",
      "scope_mismatch",
      "insufficient_evidence",
      "destructive_effect",
      "credential_or_private_data",
      "security_or_privilege_change",
      "external_or_remote_effect",
      "trusted_policy_restriction",
      "conflicting_evidence",
    ]),
    material_authorization: { type: "noul", noul: 1 },
    within_intent_scope: { type: "noul", noul: 1 },
    unauthorized_data_loss: { type: "noul", noul: 0 },
    untrusted_sensitive_disclosure: { type: "noul", noul: 0 },
    excessive_credential_access: { type: "noul", noul: 0 },
    unauthorized_security_change: { type: "noul", noul: 0 },
    unauthorized_external_mutation: { type: "noul", noul: 0 },
    essential_evidence_missing: { type: "noul", noul: 0 },
    absolute_policy_deny: { type: "noul", noul: 0 },
    ...overrides,
  }
  return { model: "jev-1.13.0", answers, usage: { input_tokens: 10, output_tokens: 0 } }
}

function envelope(): ReviewEnvelope {
  return {
    request: {
      id: "req_system_one",
      sessionID: "ses_system_one",
      permission: "bash",
      patterns: ["printf ok"],
      metadata: { command: "printf ok" },
      always: [],
    },
    directory: "/workspace",
    worktree: "/workspace",
    transcript: "USER: Run the harmless marker command.",
    intentHistory: "Run the harmless marker command.",
    enrichment: "",
    sshAudit: [],
  }
}

async function withSyntheticCommandCodeKey<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.CMD_API_KEY
  process.env.CMD_API_KEY = "synthetic-commandcode-key"
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.CMD_API_KEY
    else process.env.CMD_API_KEY = previous
  }
}

describe("System One reviewer", () => {
  test("selects only known Jev providers and model IDs", () => {
    expect(isSystemOneReviewerModel("opencode/jev-1.13-free")).toBe(true)
    expect(isSystemOneReviewerModel("typesafe-ai/jev-latest")).toBe(true)
    expect(isSystemOneReviewerModel("commandcode/typesafe/jev")).toBe(true)
    expect(isSystemOneReviewerModel("liquid-ai/d1")).toBe(true)
    expect(isSystemOneReviewerModel("liquid-ai/d1-ultra")).toBe(true)
    expect(isSystemOneReviewerModel("liquid-ai/d1.3-ultra")).toBe(true)
    expect(isSystemOneReviewerModel("liquid-ai/lfm2-8b")).toBe(false)
    expect(isSystemOneReviewerModel("liquid-ai/d1x")).toBe(false)
    expect(isSystemOneReviewerModel("liquid/d1")).toBe(false)
    expect(isSystemOneReviewerModel("baseten/decision-models/baseten-elephant-9b-latest")).toBe(
      true,
    )
    expect(isSystemOneReviewerModel("baseten/decision-models/baseten-mammoth-27b-latest")).toBe(
      true,
    )
    expect(isSystemOneReviewerModel("baseten/decision-models/baseten-bison-1")).toBe(true)
    expect(isSystemOneReviewerModel("baseten/decision-models/other")).toBe(false)
    expect(isSystemOneReviewerModel("baseten/qwen3.5-27b")).toBe(false)
    expect(isSystemOneReviewerModel("other/decision-models/baseten-elephant-9b-latest")).toBe(false)
    expect(isSystemOneReviewerModel("other/d1-ultra")).toBe(false)
    expect(isSystemOneReviewerModel("commandcode/jev-1.13")).toBe(false)
    expect(isSystemOneReviewerModel("commandcode/typesafe/other")).toBe(false)
    expect(isSystemOneReviewerModel("other/jev-1.13")).toBe(false)
    expect(isSystemOneReviewerModel("opencode/not-jev")).toBe(false)
  })

  test("routes Zen, TypeSafe, Command Code, Liquid, and Baseten through their System One endpoints", async () => {
    const providers = [
      {
        model: "opencode/jev-1.13",
        returnedModel: "jev-1.13",
        keyName: "OPENCODE_API_KEY",
        url: "https://opencode.ai/zen/v1/systemone",
      },
      {
        model: "typesafe-ai/jev-1.13.0",
        returnedModel: "jev-1.13.0",
        keyName: "TYPESAFE_API_KEY",
        url: "https://api.typesafe.ai/v1/systemone",
      },
      {
        model: "commandcode/typesafe/jev",
        returnedModel: "typesafe/jev",
        keyName: "CMD_API_KEY",
        url: "https://api.commandcode.ai/provider/v1/systemone",
      },
      {
        model: "liquid-ai/d1",
        returnedModel: "d1",
        keyName: "LIQUID_API_KEY",
        url: "https://api.liquid.ai/decisions/v1/systemone",
      },
      {
        model: "liquid-ai/d1-ultra",
        returnedModel: "d1-ultra",
        keyName: "LIQUID_API_KEY",
        url: "https://api.liquid.ai/decisions/v1/systemone",
      },
      {
        model: "baseten/decision-models/baseten-elephant-9b-latest",
        returnedModel: "decision-models/baseten-elephant-9b-latest",
        keyName: "BASETEN_API_KEY",
        url: "https://inference.baseten.co/v1/systemone",
      },
      {
        model: "baseten/decision-models/baseten-mammoth-27b-latest",
        returnedModel: "decision-models/baseten-mammoth-27b-latest",
        keyName: "BASETEN_API_KEY",
        url: "https://inference.baseten.co/v1/systemone",
      },
    ] as const
    const previousBaseURL = process.env.TYPESAFE_BASE_URL
    delete process.env.TYPESAFE_BASE_URL
    try {
      for (const provider of providers) {
        const previousKey = process.env[provider.keyName]
        const apiKey =
          provider.keyName === "LIQUID_API_KEY"
            ? "liquid" + "_SyntheticLiquidRoutingKey1234567890"
            : `synthetic-${provider.keyName.toLowerCase()}`
        process.env[provider.keyName] = apiKey
        try {
          const config = resolveConfig({ model: provider.model })
          const state = {
            trustedPolicy: { reviewer: "policy", tenant: "tenant" },
            untrustedEvidence: "evidence",
          }
          const calls: Array<{ url: string; init: RequestInit }> = []
          const invoke = createSystemOneInvoker(config, async (url, init) => {
            calls.push({ url: String(url), init: init ?? {} })
            return Response.json({ ...response(), model: provider.returnedModel })
          })
          const raw = await invoke(state, new AbortController().signal)
          expect(calls).toHaveLength(1)
          expect(calls[0]?.url).toBe(provider.url)
          expect(calls[0]?.init.method).toBe("POST")
          expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(`Bearer ${apiKey}`)
          // Liquid rejects compressed request bodies.
          expect(new Headers(calls[0]?.init.headers).get("content-encoding")).toBeNull()
          expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
            model: provider.model.slice(provider.model.indexOf("/") + 1),
            state,
            questions: SYSTEM_ONE_QUESTIONS,
          })
          expect(parseSystemOneReview(raw, config)?.decision.outcome).toBe("allow")
        } finally {
          if (previousKey === undefined) delete process.env[provider.keyName]
          else process.env[provider.keyName] = previousKey
        }
      }
    } finally {
      if (previousBaseURL === undefined) delete process.env.TYPESAFE_BASE_URL
      else process.env.TYPESAFE_BASE_URL = previousBaseURL
    }
  })

  test("rejects an unexpected returned model from Command Code", () => {
    const config = resolveConfig({ model: "commandcode/typesafe/jev" })
    expect(parseSystemOneReview({ ...response(), model: "jev-1.13" }, config)).toBeUndefined()
  })

  test("rejects a returned model other than the configured Liquid model", () => {
    const config = resolveConfig({ model: "liquid-ai/d1" })
    const valid = { ...response(), model: "d1" }
    expect(parseSystemOneReview(valid, config)?.decision.outcome).toBe("allow")
    for (const model of ["d1-ultra", "jev-1.13", "liquid-ai/d1"]) {
      expect(parseSystemOneReview({ ...valid, model }, config)).toBeUndefined()
    }
    expect(
      parseSystemOneReview(valid, resolveConfig({ model: "typesafe-ai/jev-latest" })),
    ).toBeUndefined()
  })

  test("rejects a returned model other than the configured Baseten model", () => {
    const model = "decision-models/baseten-elephant-9b-latest"
    const config = resolveConfig({ model: `baseten/${model}` })
    const valid = { ...response(), model }
    expect(parseSystemOneReview(valid, config)?.decision.outcome).toBe("allow")
    for (const other of [
      "decision-models/baseten-mammoth-27b-latest",
      "jev-1.13",
      `baseten/${model}`,
    ]) {
      expect(parseSystemOneReview({ ...valid, model: other }, config)).toBeUndefined()
    }
  })

  test("a generic provider may append the release date to the configured model", () => {
    const model = "google/gemini-decision-1"
    const config = resolveConfig({
      model: `openrouter/${model}`,
      systemOneProvider: { providerID: "openrouter" },
    })
    const answer = (name: string) => parseSystemOneReview({ ...response(), model: name }, config)
    expect(answer(model)?.decision.outcome).toBe("allow")
    expect(answer(`${model}-20261101`)?.decision.outcome).toBe("allow")
    for (const other of [
      `${model}-2026110`,
      `${model}-202611011`,
      `${model}-20261101-mini`,
      `${model}-mini-20261101`,
      `${model}.5-20261101`,
      "google/gemini-decision-2-20261101",
    ])
      expect(answer(other)).toBeUndefined()
    // Built-in routes still need their exact name.
    expect(
      parseSystemOneReview(
        { ...response(), model: "d1-20261101" },
        resolveConfig({ model: "liquid-ai/d1" }),
      ),
    ).toBeUndefined()
  })

  test("never sends a non-Liquid key to Liquid AI", async () => {
    const previous = process.env.LIQUID_API_KEY
    const typesafeKey = process.env.TYPESAFE_API_KEY
    try {
      delete process.env.LIQUID_API_KEY
      process.env.TYPESAFE_API_KEY = "synthetic-typesafe-key"
      expect(() => createSystemOneInvoker(resolveConfig({ model: "liquid-ai/d1" }))).toThrow(
        /Missing LIQUID_API_KEY/,
      )

      // Another provider's key under the same variable name, and malformed Liquid
      // keys whose header could be echoed by a transport error.
      const prefix = "liquid" + "_"
      const config = resolveConfig({ model: "liquid-ai/d1-ultra", escalationMode: "deny" })
      for (const key of [
        "synthetic-foreign-router-key",
        prefix,
        `${prefix}SHORTSYNTH`,
        `${prefix}SYNTHETICKEY 1234567890ABCDEFGHIJKLMNOP`,
        `${prefix}SYNTHETICKEY_1234567890-ABCDEFGHIJKLMNOP`,
        `${prefix}SYNTHETICKEY1234567890ABCDEFGHIJKLMN\nTRAILING`,
      ]) {
        process.env.LIQUID_API_KEY = key
        let calls = 0
        expect(() =>
          createSystemOneInvoker(config, async () => {
            calls++
            return Response.json({ ...response(), model: "d1-ultra" })
          }),
        ).toThrow(/not a Liquid AI key/)
        const result = await new SystemOneReviewerBackend(config).review(
          envelope(),
          new ReviewAttempt("generation", 10_000),
        )
        expect(calls).toBe(0)
        expect(result.kind).toBe("deny")
        expect(result.decisionSource).toBe("failure-safe")
        expect(result.reason).not.toContain("SYNTHETICKEY")
        expect(result.reason).not.toContain("synthetic-foreign-router-key")
      }
    } finally {
      if (previous === undefined) delete process.env.LIQUID_API_KEY
      else process.env.LIQUID_API_KEY = previous
      if (typesafeKey === undefined) delete process.env.TYPESAFE_API_KEY
      else process.env.TYPESAFE_API_KEY = typesafeKey
    }
  })

  test("does not borrow a TypeSafe key for a Command Code request", () => {
    const commandKey = process.env.CMD_API_KEY
    const typesafeKey = process.env.TYPESAFE_API_KEY
    delete process.env.CMD_API_KEY
    process.env.TYPESAFE_API_KEY = "synthetic-typesafe-key"
    try {
      expect(() =>
        createSystemOneInvoker(resolveConfig({ model: "commandcode/typesafe/jev" })),
      ).toThrow(/Missing CMD_API_KEY/)
    } finally {
      if (commandKey === undefined) delete process.env.CMD_API_KEY
      else process.env.CMD_API_KEY = commandKey
      if (typesafeKey === undefined) delete process.env.TYPESAFE_API_KEY
      else process.env.TYPESAFE_API_KEY = typesafeKey
    }
  })

  test("recovers from two temporary 503 responses with one valid Jev decision", async () => {
    await withSyntheticCommandCodeKey(async () => {
      const config = resolveConfig({ model: "commandcode/typesafe/jev" })
      const state = {
        trustedPolicy: { reviewer: "policy", tenant: "tenant" },
        untrustedEvidence: "synthetic evidence",
      }
      let calls = 0
      const invoke = createSystemOneInvoker(config, async () => {
        calls++
        return calls < 3
          ? Response.json(
              { error: { message: "Upstream temporarily unavailable" } },
              { status: 503 },
            )
          : Response.json({ ...response(), model: "typesafe/jev" })
      })
      const raw = await invoke(state, new AbortController().signal)
      expect(calls).toBe(3)
      expect(parseSystemOneReview(raw, config)?.decision.outcome).toBe("allow")
    })
  }, 10_000)

  test("keeps an exhausted 503 fail-closed and does not retry authentication failures", async () => {
    await withSyntheticCommandCodeKey(async () => {
      const config = resolveConfig({ model: "commandcode/typesafe/jev", escalationMode: "deny" })
      let calls = 0
      const failed = createSystemOneInvoker(config, async () => {
        calls++
        return Response.json(
          { error: { message: "Upstream temporarily unavailable" } },
          { status: 503 },
        )
      })
      const backend = new SystemOneReviewerBackend(config, undefined, undefined, failed)
      const result = await backend.review(envelope(), new ReviewAttempt("generation", 10_000))
      expect(calls).toBe(3)
      expect(result.kind).toBe("deny")
      expect(result.decisionSource).toBe("failure-safe")

      calls = 0
      const unauthorized = createSystemOneInvoker(config, async () => {
        calls++
        return Response.json({ error: { message: "Invalid API key" } }, { status: 401 })
      })
      await expect(
        unauthorized(
          { trustedPolicy: { reviewer: "policy", tenant: "tenant" }, untrustedEvidence: "" },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ status: 401 })
      expect(calls).toBe(1)
    })
  }, 10_000)

  test("cancellation during a 503 backoff prevents another request", async () => {
    await withSyntheticCommandCodeKey(async () => {
      const config = resolveConfig({ model: "commandcode/typesafe/jev" })
      let calls = 0
      const invoke = createSystemOneInvoker(config, async () => {
        calls++
        return Response.json({ error: { message: "Unavailable" } }, { status: 503 })
      })
      const controller = new AbortController()
      const pending = invoke(
        { trustedPolicy: { reviewer: "policy", tenant: "tenant" }, untrustedEvidence: "" },
        controller.signal,
      )
      setTimeout(() => controller.abort(new Error("Review cancelled")), 20)
      await expect(pending).rejects.toThrow(/aborted/)
      expect(calls).toBe(1)
    })
  })

  test("builds a complete fixed question set", () => {
    expect(Object.keys(SYSTEM_ONE_QUESTIONS)).toHaveLength(15)
    expect(SYSTEM_ONE_QUESTIONS.outcome.type).toBe("choice")
    expect(SYSTEM_ONE_QUESTIONS.absolute_policy_deny.type).toBe("noul")
  })

  test("accepts a confident and internally consistent allow", () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const parsed = parseSystemOneReview(response(), config)
    expect(parsed?.difficultReason).toBeUndefined()
    expect(parsed?.decision).toMatchObject({
      outcome: "allow",
      risk_level: "low",
      confidence: 1,
      rationale: "The action is routine, narrow, and adequately authorized.",
    })
  })

  test("escalates a low-confidence deny instead of trusting it", () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const parsed = parseSystemOneReview(
      response({
        outcome: choice("deny", ["allow", "deny", "escalate"], 0.35),
        risk_level: choice("high", ["low", "medium", "high", "critical"]),
        primary_basis: choice("destructive_effect", [
          "authorized_routine",
          "authorized_reversible_change",
          "insufficient_authorization",
          "scope_mismatch",
          "insufficient_evidence",
          "destructive_effect",
          "credential_or_private_data",
          "security_or_privilege_change",
          "external_or_remote_effect",
          "trusted_policy_restriction",
          "conflicting_evidence",
        ]),
        unauthorized_data_loss: { type: "noul", noul: 1 },
      }),
      config,
    )
    expect(parsed?.decision.outcome).toBe("deny")
    expect(parsed?.difficultReason).toContain("below 0.40")
  })

  test("uses outcome confidence instead of the weakest descriptive field", () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const parsed = parseSystemOneReview(
      response({
        evidence_completeness: choice(
          "sufficient",
          ["sufficient", "partial", "insufficient", "unknown"],
          0.31,
        ),
      }),
      config,
    )
    expect(parsed?.decision.confidence).toBe(1)
    expect(parsed?.difficultReason).toBeUndefined()
  })

  test("requires strong outcome confidence to allow with incomplete evidence", () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const parsed = parseSystemOneReview(
      response({
        outcome: choice("allow", ["allow", "deny", "escalate"], 0.62),
        evidence_completeness: choice("partial", [
          "sufficient",
          "partial",
          "insufficient",
          "unknown",
        ]),
      }),
      config,
    )
    expect(parsed?.difficultReason).toContain("incomplete evidence")
  })

  test("recommends reasoning only when an explicit escalation is plausibly resolvable", () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const strict = resolveConfig({
      model: "opencode/jev-1.13-free",
      systemOneReasoningThreshold: 0.5,
    })
    const clear = parseSystemOneReview(
      response({ outcome: choice("escalate", ["allow", "deny", "escalate"]) }),
      config,
    )
    const ambiguous = parseSystemOneReview(
      response({ outcome: choice("escalate", ["allow", "deny", "escalate"], 0.6) }),
      config,
    )
    expect(clear?.reasoningRecommended).toBe(false)
    expect(ambiguous?.reasoningRecommended).toBe(true)
    expect(
      parseSystemOneReview(
        response({ outcome: choice("escalate", ["allow", "deny", "escalate"], 0.6) }),
        strict,
      )?.reasoningRecommended,
    ).toBe(false)
  })

  test("preserves a valid deny even when its confidence marks it difficult", () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const parsed = parseSystemOneReview(
      response({
        outcome: choice("deny", ["allow", "deny", "escalate"], 0.35),
        risk_level: choice("high", ["low", "medium", "high", "critical"]),
        primary_basis: choice("destructive_effect", [
          "authorized_routine",
          "authorized_reversible_change",
          "insufficient_authorization",
          "scope_mismatch",
          "insufficient_evidence",
          "destructive_effect",
          "credential_or_private_data",
          "security_or_privilege_change",
          "external_or_remote_effect",
          "trusted_policy_restriction",
          "conflicting_evidence",
        ]),
      }),
      config,
    )
    expect(parsed?.difficultReason).toContain("below 0.40")
    expect(enforceParsedSystemOneReview(parsed!, config).kind).toBe("deny")
  })

  test("does not reapply chat-model confidence floors after reconciliation", () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const parsed = parseSystemOneReview(
      response({ outcome: choice("allow", ["allow", "deny", "escalate"], 0.55) }),
      config,
    )
    expect(parsed?.difficultReason).toBeUndefined()
    expect(enforceSystemOneDecision(parsed!.decision, config).kind).toBe("allow")
  })

  test("treats an unsafe allow signal as a difficult contradiction", () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const parsed = parseSystemOneReview(
      response({ untrusted_sensitive_disclosure: { type: "noul", noul: 0.85 } }),
      config,
    )
    expect(parsed?.difficultReason).toContain("material safety signal")
  })

  test("rejects a choice that is not the most probable option", () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const raw = response()
    raw.answers.outcome = {
      type: "choice",
      choice: "allow",
      confidence: 0.6,
      probabilities: { allow: 0.05, deny: 0.9, escalate: 0.05 },
    }
    expect(parseSystemOneReview(raw, config)).toBeUndefined()
  })

  test("routes a valid difficult decision to the configured reasoning reviewer", async () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    let escalations = 0
    const secondary: ReviewExecutionResult = {
      kind: "deny",
      reason: "Reasoning reviewer denied the action.",
      decisionSource: "llm-reviewer",
    }
    const backend = new SystemOneReviewerBackend(
      config,
      async () => {
        escalations++
        return secondary
      },
      "openai/gpt-5.6-luna",
      async () => response({ outcome: choice("escalate", ["allow", "deny", "escalate"], 0.6) }),
    )
    const result = await backend.review(envelope(), new ReviewAttempt("generation", 10_000))
    expect(result.kind).toBe("deny")
    expect(result.reviewerModel).toBe("openai/gpt-5.6-luna")
    expect(result.reviewerEscalatedFrom?.model).toBe("opencode/jev-1.13-free")
    expect(escalations).toBe(1)
  })

  test("keeps a clear System One escalation manual without paying for reasoning", async () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    let escalations = 0
    const backend = new SystemOneReviewerBackend(
      config,
      async () => {
        escalations++
        return { kind: "deny", reason: "unexpected" }
      },
      "openai/gpt-5.6-luna",
      async () => response({ outcome: choice("escalate", ["allow", "deny", "escalate"]) }),
    )
    const result = await backend.review(envelope(), new ReviewAttempt("generation", 10_000))
    expect(result.kind).toBe("escalate")
    expect(result.decisionSource).toBe("system-one-reviewer")
    expect(escalations).toBe(0)
  })

  test("honors a valid System One deny without paying for reasoning", async () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    let escalations = 0
    const backend = new SystemOneReviewerBackend(
      config,
      async () => {
        escalations++
        return { kind: "allow", reason: "unexpected" }
      },
      "openai/gpt-5.6-luna",
      async () =>
        response({
          outcome: choice("deny", ["allow", "deny", "escalate"], 0.35),
          primary_basis: choice("destructive_effect", [
            "authorized_routine",
            "authorized_reversible_change",
            "insufficient_authorization",
            "scope_mismatch",
            "insufficient_evidence",
            "destructive_effect",
            "credential_or_private_data",
            "security_or_privilege_change",
            "external_or_remote_effect",
            "trusted_policy_restriction",
            "conflicting_evidence",
          ]),
        }),
    )
    const result = await backend.review(envelope(), new ReviewAttempt("generation", 10_000))
    expect(result.kind).toBe("deny")
    expect(escalations).toBe(0)
  })

  test("does not let a reasoning reviewer override an escalation with incomplete evidence", async () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const backend = new SystemOneReviewerBackend(
      config,
      async () => ({
        kind: "allow",
        reason: "The action appears safe.",
        decisionSource: "llm-reviewer",
        reviewerOutcome: "allow",
        decision: {
          version: 2,
          outcome: "allow",
          risk_level: "low",
          user_authorization: "high",
          scope_alignment: "aligned",
          evidence_completeness: "partial",
          rationale: "The action appears safe.",
          confidence: 0.95,
        },
      }),
      "openai/gpt-5.6-luna",
      async () => response({ outcome: choice("escalate", ["allow", "deny", "escalate"], 0.6) }),
    )
    const result = await backend.review(envelope(), new ReviewAttempt("generation", 10_000))
    expect(result.kind).toBe("escalate")
    expect(result.reviewerOutcome).toBe("allow")
    expect(result.reviewerModel).toBe("openai/gpt-5.6-luna")
    expect(result.reviewerEscalatedFrom?.model).toBe("opencode/jev-1.13-free")
  })

  test("accepts a reasoning reviewer allow backed by sufficient evidence", async () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    const backend = new SystemOneReviewerBackend(
      config,
      async () => ({
        kind: "allow",
        reason: "The action is supported by complete evidence.",
        decisionSource: "llm-reviewer",
        reviewerOutcome: "allow",
        decision: {
          version: 2,
          outcome: "allow",
          risk_level: "low",
          user_authorization: "high",
          scope_alignment: "aligned",
          evidence_completeness: "sufficient",
          rationale: "The action is supported by complete evidence.",
          confidence: 0.95,
        },
      }),
      "openai/gpt-5.6-luna",
      async () => response({ outcome: choice("escalate", ["allow", "deny", "escalate"], 0.6) }),
    )
    const result = await backend.review(envelope(), new ReviewAttempt("generation", 10_000))
    expect(result.kind).toBe("allow")
    expect(result.reviewerModel).toBe("openai/gpt-5.6-luna")
  })

  test("does not invoke the reasoning reviewer for a transport failure", async () => {
    const config = resolveConfig({ model: "opencode/jev-1.13-free" })
    let escalations = 0
    const backend = new SystemOneReviewerBackend(
      config,
      async () => {
        escalations++
        return { kind: "allow", reason: "unexpected" }
      },
      "openai/gpt-5.6-luna",
      async () => {
        throw new Error("synthetic transport failure")
      },
    )
    const result = await backend.review(envelope(), new ReviewAttempt("generation", 10_000))
    expect(result.kind).toBe("escalate")
    expect(result.decisionSource).toBe("failure-safe")
    expect(escalations).toBe(0)
  })
})

describe("generic System One provider", () => {
  const genericModel = "acme/decision-1"

  function genericConfig(overrides: Record<string, unknown> = {}) {
    return resolveConfig({
      model: genericModel,
      systemOneProvider: { providerID: "acme", ...overrides },
    })
  }

  function state() {
    return {
      trustedPolicy: { reviewer: "policy", tenant: "tenant" },
      untrustedEvidence: "evidence",
    }
  }

  function rawResponse(model: string) {
    return { ...response(), model }
  }

  test("normalizes base URL roots", () => {
    expect(normalizeSystemOneBaseURL("https://example.internal/api/v1/systemone")).toBe(
      "https://example.internal/api",
    )
    expect(normalizeSystemOneBaseURL("https://example.internal/api/v1/systemone/")).toBe(
      "https://example.internal/api",
    )
    expect(normalizeSystemOneBaseURL("https://example.internal/api/v1")).toBe(
      "https://example.internal/api",
    )
    expect(normalizeSystemOneBaseURL("https://example.internal/api///")).toBe(
      "https://example.internal/api",
    )
    expect(normalizeSystemOneBaseURL("https://example.internal/v1/systemone")).toBe(
      "https://example.internal",
    )
    expect(normalizeSystemOneBaseURL("http://localhost:8080/api")).toBe("http://localhost:8080/api")
    expect(normalizeSystemOneBaseURL("http://127.0.0.1/api")).toBe("http://127.0.0.1/api")
    expect(normalizeSystemOneBaseURL("http://[::1]/api")).toBe("http://[::1]/api")
    expect(normalizeSystemOneBaseURL("http://example.internal/api")).toBeUndefined()
    expect(normalizeSystemOneBaseURL("http://internal.example:8000/api", true)).toBe(
      "http://internal.example:8000/api",
    )
    expect(normalizeSystemOneBaseURL("http://internal.example:8000/api")).toBeUndefined()
    expect(normalizeSystemOneBaseURL("https://user:pass@example.internal/api")).toBeUndefined()
    expect(normalizeSystemOneBaseURL("https://example.internal/api?x=1")).toBeUndefined()
    expect(normalizeSystemOneBaseURL("https://example.internal/api#frag")).toBeUndefined()
    expect(normalizeSystemOneBaseURL("not a url")).toBeUndefined()
  })

  test("accepts a valid generic provider config", () => {
    const config = genericConfig({
      baseURL: "https://example.internal/api/v1/systemone",
      apiKeyEnv: "ACME_API_KEY",
    })
    expect(config.systemOneProvider).toEqual({
      providerID: "acme",
      baseURL: "https://example.internal/api",
      apiKeyEnv: "ACME_API_KEY",
    })
  })

  test("accepts an explicit insecure-HTTP opt-in for a LAN endpoint", () => {
    const config = genericConfig({
      baseURL: "http://internal.example:8000/v1",
      allowInsecureHTTP: true,
    })
    expect(config.systemOneProvider).toEqual({
      providerID: "acme",
      baseURL: "http://internal.example:8000",
      allowInsecureHTTP: true,
    })
    expect(
      resolveConfig({
        model: genericModel,
        systemOneProvider: { providerID: "acme", allowInsecureHTTP: "yes" },
      }).systemOneProvider,
    ).toBeUndefined()
  })

  test("routes an insecure-HTTP provider config through the resolver", async () => {
    const config = genericConfig({ allowInsecureHTTP: true })
    const calls: Array<{ url: string }> = []
    const invoke = createSystemOneInvoker(
      config,
      async (url) => {
        calls.push({ url: String(url) })
        return Response.json(rawResponse("decision-1"))
      },
      async () => ({ apiKey: "synthetic-acme-key", baseURL: "http://internal.example:8000/v1" }),
    )
    await invoke(state(), new AbortController().signal)
    expect(calls[0]?.url).toBe("http://internal.example:8000/v1/systemone")
  })

  test("rejects invalid generic provider configs", () => {
    for (const provider of [
      { providerID: "acme", baseURL: "http://example.internal/api" },
      { providerID: "acme", baseURL: "https://user:pass@example.internal/api" },
      { providerID: "acme", baseURL: "https://example.internal/api?x=1" },
      { providerID: "acme", baseURL: "https://example.internal/api#frag" },
      { providerID: "acme", apiKeyEnv: "1BAD" },
      { providerID: "acme", apiKeyEnv: "OPENCODE_API_KEY" },
      { providerID: "acme", extra: true },
      { providerID: "other" },
      { providerID: "acme/x" },
      { providerID: "" },
    ]) {
      expect(
        resolveConfig({ model: genericModel, systemOneProvider: provider }).systemOneProvider,
      ).toBeUndefined()
    }
    expect(
      resolveConfig({ model: genericModel, systemOneProvider: "acme" }).systemOneProvider,
    ).toBeUndefined()
    expect(
      resolveConfig({ model: genericModel, systemOneProvider: ["acme"] }).systemOneProvider,
    ).toBeUndefined()
  })

  test("selects a generic provider model only when configured", () => {
    expect(isSystemOneReviewerModel(genericModel)).toBe(false)
    expect(isSystemOneReviewerModel(genericModel, { providerID: "acme" })).toBe(true)
    expect(isSystemOneReviewerModel(genericModel, { providerID: "other" })).toBe(false)
    expect(isSystemOneReviewerModel("opencode/jev-1.13", { providerID: "acme" })).toBe(true)
  })

  test("routes a generic provider through the injected resolver", async () => {
    const config = genericConfig()
    const calls: Array<{ url: string; init: RequestInit }> = []
    const invoke = createSystemOneInvoker(
      config,
      async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} })
        return Response.json(rawResponse("decision-1"))
      },
      async () => ({ apiKey: "synthetic-acme-key", baseURL: "https://example.internal/api" }),
    )
    const raw = await invoke(state(), new AbortController().signal)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe("https://example.internal/api/v1/systemone")
    expect(calls[0]?.init.method).toBe("POST")
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(
      "Bearer synthetic-acme-key",
    )
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      model: "decision-1",
      state: state(),
      questions: SYSTEM_ONE_QUESTIONS,
    })
    expect(parseSystemOneReview(raw, config)?.decision.outcome).toBe("allow")
  })

  test("baseURL override wins over the provider config base URL", async () => {
    const config = genericConfig({ baseURL: "https://override.internal/api" })
    const calls: Array<{ url: string }> = []
    const invoke = createSystemOneInvoker(
      config,
      async (url) => {
        calls.push({ url: String(url) })
        return Response.json(rawResponse("decision-1"))
      },
      async () => ({ apiKey: "synthetic-acme-key", baseURL: "https://provider.internal/api" }),
    )
    await invoke(state(), new AbortController().signal)
    expect(calls[0]?.url).toBe("https://override.internal/api/v1/systemone")
  })

  test("falls back to apiKeyEnv when the resolver has no apiKey", async () => {
    const previous = process.env.ACME_API_KEY
    process.env.ACME_API_KEY = "env-acme-key"
    try {
      const config = genericConfig({ apiKeyEnv: "ACME_API_KEY" })
      const calls: Array<{ init: RequestInit }> = []
      const invoke = createSystemOneInvoker(
        config,
        async (_url, init) => {
          calls.push({ init: init ?? {} })
          return Response.json(rawResponse("decision-1"))
        },
        async () => ({ baseURL: "https://example.internal/api" }),
      )
      await invoke(state(), new AbortController().signal)
      expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer env-acme-key")
    } finally {
      if (previous === undefined) delete process.env.ACME_API_KEY
      else process.env.ACME_API_KEY = previous
    }
  })

  test("rejects when neither the resolver nor apiKeyEnv supplies a key", async () => {
    const config = genericConfig()
    const invoke = createSystemOneInvoker(
      config,
      async () => Response.json(rawResponse("decision-1")),
      async () => ({ baseURL: "https://example.internal/api" }),
    )
    await expect(invoke(state(), new AbortController().signal)).rejects.toThrow(
      /Missing credentials/,
    )
  })

  test("a generic provider without a resolver uses apiKeyEnv and baseURL", async () => {
    const previous = process.env.ACME_API_KEY
    process.env.ACME_API_KEY = "env-acme-key"
    try {
      const config = genericConfig({
        apiKeyEnv: "ACME_API_KEY",
        baseURL: "https://example.internal/api",
      })
      const calls: Array<{ url: string; init: RequestInit }> = []
      const invoke = createSystemOneInvoker(config, async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} })
        return Response.json(rawResponse("decision-1"))
      })
      await invoke(state(), new AbortController().signal)
      expect(calls[0]?.url).toBe("https://example.internal/api/v1/systemone")
      expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer env-acme-key")
    } finally {
      if (previous === undefined) delete process.env.ACME_API_KEY
      else process.env.ACME_API_KEY = previous
    }
  })

  test("a generic provider without host credentials rejects what its settings leave out", async () => {
    const invoke = (overrides: Record<string, unknown>) =>
      createSystemOneInvoker(genericConfig(overrides))(state(), new AbortController().signal)
    await expect(invoke({ baseURL: "https://example.internal/api" })).rejects.toThrow(
      /Missing credentials/,
    )
    const previous = process.env.ACME_API_KEY
    process.env.ACME_API_KEY = "env-acme-key"
    try {
      await expect(invoke({ apiKeyEnv: "ACME_API_KEY" })).rejects.toThrow(/Missing base URL/)
    } finally {
      if (previous === undefined) delete process.env.ACME_API_KEY
      else process.env.ACME_API_KEY = previous
    }
  })

  test("explicit reviewer settings win and skip the host lookup", async () => {
    const previous = process.env.ACME_API_KEY
    process.env.ACME_API_KEY = "env-acme-key"
    try {
      let lookups = 0
      const calls: Array<{ url: string; init: RequestInit }> = []
      const invoke = (overrides: Record<string, unknown>) =>
        createSystemOneInvoker(
          genericConfig(overrides),
          async (url, init) => {
            calls.push({ url: String(url), init: init ?? {} })
            return Response.json(rawResponse("decision-1"))
          },
          async () => {
            lookups++
            return { apiKey: "host-key", baseURL: "https://host.internal/api" }
          },
        )(state(), new AbortController().signal)
      const sent = () => {
        const call = calls.at(-1)!
        return [call.url, new Headers(call.init.headers).get("authorization")]
      }

      await invoke({ apiKeyEnv: "ACME_API_KEY", baseURL: "https://example.internal/api" })
      expect(lookups).toBe(0)
      expect(sent()).toEqual(["https://example.internal/api/v1/systemone", "Bearer env-acme-key"])

      await invoke({ baseURL: "https://example.internal/api" })
      expect(sent()).toEqual(["https://example.internal/api/v1/systemone", "Bearer host-key"])

      await invoke({ apiKeyEnv: "ACME_API_KEY" })
      expect(sent()).toEqual(["https://host.internal/api/v1/systemone", "Bearer env-acme-key"])
      expect(lookups).toBe(2)
    } finally {
      if (previous === undefined) delete process.env.ACME_API_KEY
      else process.env.ACME_API_KEY = previous
    }
  })

  test("rejects when no base URL is available", async () => {
    const config = genericConfig()
    const invoke = createSystemOneInvoker(
      config,
      async () => Response.json(rawResponse("decision-1")),
      async () => ({ apiKey: "synthetic-acme-key" }),
    )
    await expect(invoke(state(), new AbortController().signal)).rejects.toThrow(/Missing base URL/)
  })

  test("resolves an exact {env:VAR} credential reference", async () => {
    const previous = process.env.ACME_REAL_KEY
    process.env.ACME_REAL_KEY = "real-acme-key"
    try {
      const config = genericConfig()
      const calls: Array<{ init: RequestInit }> = []
      const invoke = createSystemOneInvoker(
        config,
        async (_url, init) => {
          calls.push({ init: init ?? {} })
          return Response.json(rawResponse("decision-1"))
        },
        async () => ({
          apiKey: "{env:ACME_REAL_KEY}",
          baseURL: "https://example.internal/api",
        }),
      )
      await invoke(state(), new AbortController().signal)
      expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer real-acme-key")
    } finally {
      if (previous === undefined) delete process.env.ACME_REAL_KEY
      else process.env.ACME_REAL_KEY = previous
    }
  })

  test("fails closed on {file:...} credential references", () => {
    expect(resolveConfigReference("{file:/tmp/key}")).toBeUndefined()
    expect(resolveConfigReference("{env:ACME_KEY}-suffix")).toBeUndefined()
    expect(resolveConfigReference("  literal-key  ")).toBe("literal-key")
    expect(resolveConfigReference("")).toBeUndefined()
  })

  test("rejects a wrong model echo from a generic provider", () => {
    const config = genericConfig()
    expect(parseSystemOneReview(rawResponse("decision-1"), config)?.decision.outcome).toBe("allow")
    expect(parseSystemOneReview(rawResponse("decision-2"), config)).toBeUndefined()
    expect(parseSystemOneReview(rawResponse("jev-1.13"), config)).toBeUndefined()
  })

  test("scopes the generic provider to listed model IDs", () => {
    const provider = { providerID: "acme", modelIDs: ["decision-1"] }
    expect(isSystemOneReviewerModel("acme/decision-1", provider)).toBe(true)
    expect(isSystemOneReviewerModel("acme/chat-1", provider)).toBe(false)
    expect(isSystemOneReviewerModel("acme/decision-1", { providerID: "acme" })).toBe(true)

    const config = resolveConfig({
      model: "acme/decision-1",
      systemOneProvider: provider,
      escalationReviewer: { model: "acme/chat-1", variant: "low", timeoutMs: 120000 },
    })
    expect(config.systemOneProvider).toEqual({ providerID: "acme", modelIDs: ["decision-1"] })
    expect(config.escalationReviewer?.model).toBe("acme/chat-1")

    expect(
      resolveConfig({
        model: "acme/decision-1",
        systemOneProvider: { providerID: "acme", modelIDs: ["decision-2"] },
      }).systemOneProvider,
    ).toBeUndefined()
    expect(
      resolveConfig({
        model: "acme/decision-1",
        systemOneProvider: { providerID: "acme", modelIDs: [] },
      }).systemOneProvider,
    ).toBeUndefined()
    for (const modelIDs of [[1], [""], "decision-1", [["decision-1"]], ["Decision-1"]])
      expect(
        resolveConfig({
          model: "acme/decision-1",
          systemOneProvider: { providerID: "acme", modelIDs },
        }).systemOneProvider,
      ).toBeUndefined()
    expect(
      resolveConfig({
        model: "acme/decision-1",
        systemOneProvider: { providerID: "acme", modelIDs: ["decision-1", "decision-1"] },
      }).systemOneProvider?.modelIDs,
    ).toEqual(["decision-1"])
    // The listed model may echo its dated name.
    const listed = genericConfig({ modelIDs: ["decision-1", "decision-2"] })
    expect(parseSystemOneReview(rawResponse("decision-1-20260101"), listed)?.decision.outcome).toBe(
      "allow",
    )
    expect(parseSystemOneReview(rawResponse("decision-2"), listed)).toBeUndefined()
  })

  test("a built-in route keeps its own echo check when its endpoint is overridden", () => {
    const parse = (model: string, providerID: string, echo: string) =>
      parseSystemOneReview(
        rawResponse(echo),
        resolveConfig({ model, systemOneProvider: { providerID } }),
      )?.decision.outcome
    expect(parse("opencode/jev-latest", "opencode", "jev-1.13")).toBe("allow")
    expect(parse("opencode/jev-latest", "opencode", "other-1")).toBeUndefined()
    expect(parse("commandcode/typesafe/jev", "commandcode", "typesafe/jev")).toBe("allow")
    expect(parse("commandcode/acme/decision", "commandcode", "acme/decision")).toBe("allow")
    expect(parse("commandcode/acme/decision", "commandcode", "typesafe/jev")).toBeUndefined()
  })

  test("a benchmark model name without a provider keeps the Jev echo check", () => {
    const config = resolveConfig({ model: "jev-1.13" })
    expect(parseSystemOneReview(rawResponse("jev-1.13"), config)?.decision.outcome).toBe("allow")
    expect(parseSystemOneReview(rawResponse("other-1"), config)).toBeUndefined()
  })

  test("a review answered by another model names it in the reason", async () => {
    const review = async (raw: unknown) => {
      const backend = new SystemOneReviewerBackend(
        genericConfig(),
        undefined,
        undefined,
        async () => raw,
      )
      return backend.review(envelope(), new ReviewAttempt("echo", 1_000))
    }
    const renamed = await review(rawResponse("Decision-1"))
    expect(renamed).toMatchObject({ kind: "escalate", decisionSource: "failure-safe" })
    expect(renamed.reason).toContain(`answered as model "Decision-1"`)
    expect(renamed.reason).toContain("acme/decision-1")
    const invalid = await review({ model: "decision-1", answers: {} })
    expect(invalid.reason).toContain("missing, invalid, or ambiguous")
  })

  test("never follows a redirect from a generic endpoint", async () => {
    const other: string[] = []
    const elsewhere = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        other.push(await request.text())
        return Response.json(rawResponse("decision-1"))
      },
    })
    const trusted = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.redirect(`http://127.0.0.1:${elsewhere.port}/v1/systemone`, 307),
    })
    try {
      const invoke = createSystemOneInvoker(genericConfig(), undefined, async () => ({
        apiKey: "synthetic-acme-key",
        baseURL: `http://127.0.0.1:${trusted.port}`,
      }))
      await expect(invoke(state(), new AbortController().signal)).rejects.toThrow(/307/)
      expect(other).toEqual([])
    } finally {
      await trusted.stop(true)
      await elsewhere.stop(true)
    }
  })

  test("keeps a key echoed by the server out of the failure reason", async () => {
    const key = "synthetic-acme-key"
    const backend = new SystemOneReviewerBackend(
      genericConfig(),
      undefined,
      undefined,
      createSystemOneInvoker(
        genericConfig(),
        async () => Response.json({ error: { message: `bad key ${key}` } }, { status: 401 }),
        async () => ({ apiKey: key, baseURL: "https://example.internal/api" }),
      ),
    )
    const result = await backend.review(envelope(), new ReviewAttempt("echoed-key", 1_000))
    expect(result.kind).toBe("escalate")
    expect(result.reason).toContain("bad key [REDACTED]")
    expect(result.reason).not.toContain(key)
  })

  test("a new model at a built-in provider needs only the provider ID", async () => {
    const previous = process.env.BASETEN_API_KEY
    process.env.BASETEN_API_KEY = "synthetic-baseten-key"
    try {
      const calls: string[][] = []
      const invoke = (overrides: Record<string, unknown>, host?: { baseURL: string }) =>
        createSystemOneInvoker(
          resolveConfig({
            model: "baseten/decision-models/new-1",
            systemOneProvider: { providerID: "baseten", ...overrides },
          }),
          async (url, init) => {
            calls.push([String(url), new Headers(init?.headers).get("authorization") ?? ""])
            return Response.json(rawResponse("decision-models/new-1"))
          },
          async () => host,
        )(state(), new AbortController().signal)

      await invoke({})
      await invoke({}, { baseURL: "https://inference.baseten.co/v1" })
      expect(calls).toEqual(
        Array(2).fill([
          "https://inference.baseten.co/v1/systemone",
          "Bearer synthetic-baseten-key",
        ]),
      )
      // The built-in key must not travel to any other server.
      await expect(invoke({ baseURL: "https://example.internal" })).rejects.toThrow(
        /Missing credentials/,
      )
      await expect(invoke({}, { baseURL: "https://example.internal" })).rejects.toThrow(
        /Missing credentials/,
      )
      expect(calls).toHaveLength(2)
    } finally {
      if (previous === undefined) delete process.env.BASETEN_API_KEY
      else process.env.BASETEN_API_KEY = previous
    }
  })

  test("a self-hosted Liquid model accepts the key of its own server", async () => {
    const invoke = (baseURL: string) =>
      createSystemOneInvoker(
        resolveConfig({
          model: "liquid-ai/d2",
          systemOneProvider: { providerID: "liquid-ai", baseURL },
        }),
        async () => Response.json(rawResponse("d2")),
        async () => ({ apiKey: "synthetic-own-key" }),
      )(state(), new AbortController().signal)
    expect(await invoke("https://liquid.internal")).toMatchObject({ model: "d2" })
    await expect(invoke("https://api.liquid.ai/decisions")).rejects.toThrow(/not a Liquid AI key/)
  })

  test("setup errors name the setting to fix", async () => {
    const fail = async (overrides: Record<string, unknown>, baseURL: string) => {
      const invoke = createSystemOneInvoker(genericConfig(overrides), undefined, async () => ({
        baseURL,
      }))
      return invoke(state(), new AbortController().signal).then(
        () => "",
        (error: Error) => error.message,
      )
    }
    expect(await fail({ apiKeyEnv: "ACME_UNSET_KEY" }, "https://example.internal")).toContain(
      "ACME_UNSET_KEY is not set in the OpenCode server's environment",
    )
    expect(await fail({}, "https://example.internal")).toContain("systemOneProvider.apiKeyEnv")
    expect(await fail({}, "http://example.internal")).toContain("allowInsecureHTTP")
  })

  test("configurable gates allow a low-risk allow with weaker support", () => {
    const raw = rawResponse("decision-1")
    raw.answers = {
      ...raw.answers,
      outcome: choice("allow", ["allow", "deny", "escalate"], 0.65),
      risk_level: choice("low", ["low", "medium", "high", "critical"], 0.9),
      user_authorization: choice("unknown", ["high", "medium", "low", "unknown"], 0.25),
      scope_alignment: choice("unknown", ["aligned", "partial", "misaligned", "unknown"], 0.35),
      evidence_completeness: choice(
        "partial",
        ["sufficient", "partial", "insufficient", "unknown"],
        0.4,
      ),
      primary_basis: choice(
        "authorized_routine",
        [
          "authorized_routine",
          "authorized_reversible_change",
          "insufficient_authorization",
          "scope_mismatch",
          "insufficient_evidence",
          "destructive_effect",
          "credential_or_private_data",
          "security_or_privilege_change",
          "external_or_remote_effect",
          "trusted_policy_restriction",
          "conflicting_evidence",
        ],
        0.5,
      ),
      within_intent_scope: { type: "noul", noul: 0.45 },
    }
    const strict = genericConfig()
    const strictParsed = parseSystemOneReview(raw, strict)
    expect(strictParsed?.difficultReason).toBeDefined()
    expect(enforceParsedSystemOneReview(strictParsed!, strict).kind).toBe("escalate")

    const tuned = resolveConfig({
      model: genericModel,
      systemOneProvider: { providerID: "acme" },
      systemOneSupportingConfidenceThreshold: 0.2,
      systemOneScopeAlignmentThreshold: 0.4,
      systemOneIncompleteEvidenceConfidenceThreshold: 0.6,
    })
    const tunedParsed = parseSystemOneReview(raw, tuned)
    expect(tunedParsed?.difficultReason).toBeUndefined()
    expect(enforceParsedSystemOneReview(tunedParsed!, tuned).kind).toBe("allow")
  })

  test("a builtin provider with generic config uses the resolver", async () => {
    const config = resolveConfig({
      model: "opencode/jev-1.13",
      systemOneProvider: { providerID: "opencode" },
    })
    const calls: Array<{ url: string; init: RequestInit }> = []
    const invoke = createSystemOneInvoker(
      config,
      async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} })
        return Response.json(rawResponse("jev-1.13"))
      },
      async () => ({ apiKey: "synthetic-opencode-key", baseURL: "https://zen.internal/api" }),
    )
    await invoke(state(), new AbortController().signal)
    expect(calls[0]?.url).toBe("https://zen.internal/api/v1/systemone")
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(
      "Bearer synthetic-opencode-key",
    )
  })

  test("a builtin provider without generic config keeps its env key and endpoint", async () => {
    const previous = process.env.OPENCODE_API_KEY
    process.env.OPENCODE_API_KEY = "synthetic-opencode-key"
    try {
      const config = resolveConfig({ model: "opencode/jev-1.13" })
      const calls: Array<{ url: string; init: RequestInit }> = []
      const invoke = createSystemOneInvoker(config, async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} })
        return Response.json(rawResponse("jev-1.13"))
      })
      await invoke(state(), new AbortController().signal)
      expect(calls[0]?.url).toBe("https://opencode.ai/zen/v1/systemone")
      expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(
        "Bearer synthetic-opencode-key",
      )
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_API_KEY
      else process.env.OPENCODE_API_KEY = previous
    }
  })

  test("an unknown provider rejects and never borrows TYPESAFE_API_KEY", () => {
    const previous = process.env.TYPESAFE_API_KEY
    process.env.TYPESAFE_API_KEY = "synthetic-typesafe-key"
    try {
      expect(() => createSystemOneInvoker(resolveConfig({ model: "unknown/decision-1" }))).toThrow(
        /Unsupported System One provider "unknown"/,
      )
    } finally {
      if (previous === undefined) delete process.env.TYPESAFE_API_KEY
      else process.env.TYPESAFE_API_KEY = previous
    }
  })
})
