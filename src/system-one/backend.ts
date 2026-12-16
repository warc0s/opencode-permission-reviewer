import { TypeSafeClient } from "@typesafe-ai/sdk"
import type { ReviewAttempt } from "../core/review-attempt.ts"
import { buildEvidenceResult } from "../context.ts"
import { applyEscalationDisposition } from "../escalation.ts"
import { formatFailureReason } from "../failure-reason.ts"
import { DEFAULT_TENANT_POLICY, REVIEWER_SYSTEM_PROMPT } from "../policy.ts"
import { redactSecrets } from "../redact.ts"
import {
  normalizeSystemOneBaseURL,
  splitModel,
  SYSTEM_ONE_BUILTIN_BASE_URL,
  SYSTEM_ONE_BUILTIN_KEY_ENV,
} from "../config.ts"
import type {
  ProviderCredentialResolver,
  ReviewEnvelope,
  ReviewExecutionResult,
  ReviewerConfig,
} from "../types.ts"
import {
  enforceParsedSystemOneReview,
  parseSystemOneReview,
  unexpectedSystemOneModel,
  SYSTEM_ONE_QUESTIONS,
  type SystemOneState,
} from "./review.ts"

export type ReasoningEscalation = (
  envelope: ReviewEnvelope,
  attempt: ReviewAttempt,
) => Promise<ReviewExecutionResult>

export type SystemOneInvoke = (state: SystemOneState, signal: AbortSignal) => Promise<unknown>

const SYSTEM_ONE_RETRY = {
  maxRetries: 2,
  backoffInitialMs: 400,
  backoffMaxMs: 800,
  httpStatuses: new Set([503]),
  respectRetryAfter: false,
  apiConnectionError: false,
  apiTimeoutError: false,
}

function reconcileReasoningEscalation(result: ReviewExecutionResult): ReviewExecutionResult {
  if (result.kind !== "allow" || result.decision?.evidence_completeness === "sufficient") {
    return result
  }
  const reviewerOutcome = result.decision?.outcome ?? result.reviewerOutcome
  return {
    ...result,
    kind: "escalate",
    reason:
      "The reasoning reviewer did not find sufficient evidence to override the System One escalation.",
    ...(reviewerOutcome === undefined ? {} : { reviewerOutcome }),
  }
}

/** Resolve a config reference defensively. OpenCode substitutes `{env:VAR}` at
 *  load, but an unsubstituted exact reference is resolved here from the process
 *  environment. `{file:...}` and any other interpolation fail closed. */
export function resolveConfigReference(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  const envMatch = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed)
  const envName = envMatch?.[1]
  if (envName !== undefined) {
    const resolved = process.env[envName]?.trim()
    return resolved !== undefined && resolved.length > 0 ? resolved : undefined
  }
  if (trimmed.includes("{env:") || trimmed.includes("{file:")) return undefined
  return trimmed
}

/** A rejecting server can echo the request's key in its error body. Keep it out
 *  of the failure reason, which reaches the agent, the UI, and the audit. */
function withoutKey(error: unknown, apiKey: string): unknown {
  // Servers without authentication take a short placeholder, not a secret.
  if (apiKey.length < 8) return error
  let current = error
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    if (current.message.includes(apiKey))
      current.message = current.message.replaceAll(apiKey, "[REDACTED]")
    current = current.cause
  }
  return error
}

export function createSystemOneInvoker(
  config: ReviewerConfig,
  fetchImpl?: TypeSafeClient["fetch"],
  resolveCredentials?: ProviderCredentialResolver,
): SystemOneInvoke {
  const { providerID, modelID } = splitModel(config.model)
  const generic =
    config.systemOneProvider?.providerID === providerID ? config.systemOneProvider : undefined
  const builtinKeyEnv = SYSTEM_ONE_BUILTIN_KEY_ENV[providerID]
  const builtinBaseURL = SYSTEM_ONE_BUILTIN_BASE_URL[providerID]
  if (generic === undefined && builtinKeyEnv === undefined) {
    throw new Error(`Unsupported System One provider "${providerID}" for reviewer ${config.model}`)
  }

  const buildClient = (apiKey: string, baseURL: string | undefined): TypeSafeClient => {
    // Other providers also read LIQUID_API_KEY; never send a foreign key to
    // Liquid AI. The full shape check also keeps a malformed key out of
    // transport errors, which can echo the Authorization header. A Liquid model
    // on the user's own server takes whatever key that server expects.
    if (
      providerID === "liquid-ai" &&
      baseURL === builtinBaseURL &&
      !/^liquid_[A-Za-z0-9]{32,}$/.test(apiKey)
    ) {
      throw new Error(`LIQUID_API_KEY is not a Liquid AI key (expected the "liquid_" prefix)`)
    }
    // Evidence goes only to the configured server: a redirect from a generic
    // endpoint is an error, never a second destination.
    const send = fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    const clientFetch: TypeSafeClient["fetch"] | undefined =
      generic === undefined
        ? fetchImpl
        : (input, init) => send(input, { ...init, redirect: "manual" })
    return new TypeSafeClient({
      apiKey,
      ...(baseURL === undefined ? {} : { baseURL }),
      defaultModel: modelID,
      logLevel: "off",
      timeout: config.timeoutMs,
      retry: SYSTEM_ONE_RETRY,
      ...(clientFetch ? { fetch: clientFetch } : {}),
    })
  }

  const invokeWith = (apiKey: string, baseURL: string | undefined): SystemOneInvoke => {
    const client = buildClient(apiKey, baseURL)
    return async (state, signal) => {
      const deadline = AbortSignal.timeout(config.timeoutMs)
      const boundedSignal = AbortSignal.any([signal, deadline])
      try {
        const { data } = await client
          .systemOne(
            { model: modelID, state, questions: SYSTEM_ONE_QUESTIONS },
            { signal: boundedSignal, timeout: config.timeoutMs },
          )
          .withResponse()
        return data
      } catch (error) {
        throw withoutKey(error, apiKey)
      }
    }
  }

  if (generic === undefined) {
    const apiKey = process.env[builtinKeyEnv!]?.trim()
    if (!apiKey) throw new Error(`Missing ${builtinKeyEnv} for System One reviewer ${config.model}`)
    return invokeWith(apiKey, builtinBaseURL)
  }

  // Generic path: explicit reviewer settings win and need no host lookup. The
  // host's trusted provider config fills in whatever they leave out, and a
  // built-in provider's own endpoint and key cover the rest, so a model newer
  // than the built-in routes needs nothing but its provider ID.
  return async (state, signal) => {
    const explicitKey =
      generic.apiKeyEnv === undefined ? undefined : process.env[generic.apiKeyEnv]?.trim()
    const host =
      explicitKey && generic.baseURL !== undefined
        ? undefined
        : await resolveCredentials?.(providerID, signal)
    const label = `System One provider "${providerID}" (reviewer ${config.model})`
    const rawBaseURL = generic.baseURL ?? resolveConfigReference(host?.baseURL)
    if (rawBaseURL === undefined && builtinKeyEnv === undefined) {
      throw new Error(
        `Missing base URL for ${label}: set systemOneProvider.baseURL or the provider's base URL in the global OpenCode config`,
      )
    }
    const baseURL =
      rawBaseURL === undefined
        ? builtinBaseURL
        : normalizeSystemOneBaseURL(rawBaseURL, generic.allowInsecureHTTP === true)
    if (rawBaseURL !== undefined && baseURL === undefined) {
      throw new Error(
        `Invalid base URL for ${label}: use an HTTPS URL without credentials or query, or set systemOneProvider.allowInsecureHTTP for plain HTTP on a trusted host`,
      )
    }
    // A built-in provider's key only ever goes to that provider's own endpoint.
    const builtinKey =
      builtinKeyEnv !== undefined && baseURL === builtinBaseURL
        ? process.env[builtinKeyEnv]?.trim()
        : undefined
    const apiKey = explicitKey || resolveConfigReference(host?.apiKey) || builtinKey
    if (!apiKey) {
      const source =
        generic.apiKeyEnv === undefined
          ? "set systemOneProvider.apiKeyEnv or the provider's API key in the global OpenCode config"
          : `${generic.apiKeyEnv} is not set in the OpenCode server's environment`
      throw new Error(`Missing credentials for ${label}: ${source}`)
    }
    return invokeWith(apiKey, baseURL)(state, signal)
  }
}

/** Calls Jev directly and delegates only valid but difficult decisions. */
export class SystemOneReviewerBackend {
  private readonly jobs = new Set<Promise<ReviewExecutionResult>>()

  constructor(
    private readonly config: ReviewerConfig,
    private readonly escalation?: ReasoningEscalation,
    private readonly escalationModel?: string,
    private readonly invoke?: SystemOneInvoke,
    private readonly recordReviewerMs?: (envelope: ReviewEnvelope, ms: number) => void,
    private readonly resolveCredentials?: ProviderCredentialResolver,
  ) {}

  owns(): boolean {
    return false
  }

  review(
    envelope: ReviewEnvelope,
    attempt: ReviewAttempt,
    escalation: ReasoningEscalation | undefined = this.escalation,
    resolveCredentials: ProviderCredentialResolver | undefined = this.resolveCredentials,
  ): Promise<ReviewExecutionResult> {
    const job = this.runReview(envelope, attempt, escalation, resolveCredentials).finally(() =>
      this.jobs.delete(job),
    )
    this.jobs.add(job)
    return job
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.jobs])
  }

  private async runReview(
    envelope: ReviewEnvelope,
    attempt: ReviewAttempt,
    escalation: ReasoningEscalation | undefined,
    resolveCredentials: ProviderCredentialResolver | undefined,
  ): Promise<ReviewExecutionResult> {
    const started = performance.now()
    try {
      const evidence = buildEvidenceResult(envelope, this.config)
      envelope.actionEvidenceComplete =
        envelope.actionEvidenceComplete !== false && evidence.actionEvidenceComplete
      const state: SystemOneState = {
        trustedPolicy: {
          reviewer: REVIEWER_SYSTEM_PROMPT,
          tenant: redactSecrets(this.config.policy ?? DEFAULT_TENANT_POLICY),
        },
        untrustedEvidence: evidence.text,
      }
      const response = await attempt.wait(
        (this.invoke ?? createSystemOneInvoker(this.config, undefined, resolveCredentials))(
          state,
          attempt.signal,
        ),
      )
      const parsed = parseSystemOneReview(response, this.config)
      if (!parsed) {
        const unexpectedModel = unexpectedSystemOneModel(response, this.config)
        return applyEscalationDisposition(
          {
            kind: "escalate",
            reason:
              unexpectedModel === undefined
                ? "System One reviewer returned a missing, invalid, or ambiguous decision."
                : `System One reviewer answered as model ${redactSecrets(JSON.stringify(unexpectedModel.slice(0, 120)))}, which does not match the configured ${this.config.model}.`,
            decisionSource: "failure-safe",
            reviewerModel: this.config.model,
          },
          this.config,
          "invalid-decision",
        )
      }

      const enforced = enforceParsedSystemOneReview(parsed, this.config)
      if (enforced.kind !== "escalate") {
        return {
          ...enforced,
          decisionSource: "system-one-reviewer",
          reviewerModel: this.config.model,
        }
      }

      if (escalation && this.escalationModel && parsed.reasoningRecommended) {
        const secondary = reconcileReasoningEscalation(await escalation(envelope, attempt))
        return {
          ...secondary,
          reviewerModel: secondary.reviewerModel ?? this.escalationModel,
          reviewerEscalatedFrom: { model: this.config.model, reason: enforced.reason },
        }
      }

      return applyEscalationDisposition(
        {
          ...enforced,
          decisionSource: "system-one-reviewer",
          reviewerModel: this.config.model,
        },
        this.config,
        "general",
      )
    } catch (error) {
      return applyEscalationDisposition(
        {
          kind: "escalate",
          reason: formatFailureReason("System One reviewer", error),
          decisionSource: "failure-safe",
          reviewerModel: this.config.model,
        },
        this.config,
        "reviewer-failure",
      )
    } finally {
      const elapsed = performance.now() - started
      envelope.timings = { ...envelope.timings, reviewerMs: elapsed }
      this.recordReviewerMs?.(envelope, elapsed)
    }
  }
}
