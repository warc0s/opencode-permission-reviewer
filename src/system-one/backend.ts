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
    // transport errors, which can echo the Authorization header.
    if (providerID === "liquid-ai" && !/^liquid_[A-Za-z0-9]{32,}$/.test(apiKey)) {
      throw new Error(`LIQUID_API_KEY is not a Liquid AI key (expected the "liquid_" prefix)`)
    }
    return new TypeSafeClient({
      apiKey,
      ...(baseURL === undefined ? {} : { baseURL }),
      defaultModel: modelID,
      logLevel: "off",
      timeout: config.timeoutMs,
      retry: SYSTEM_ONE_RETRY,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    })
  }

  const invokeWith =
    (client: TypeSafeClient): SystemOneInvoke =>
    async (state, signal) => {
      const deadline = AbortSignal.timeout(config.timeoutMs)
      const boundedSignal = AbortSignal.any([signal, deadline])
      const { data } = await client
        .systemOne(
          { model: modelID, state, questions: SYSTEM_ONE_QUESTIONS },
          { signal: boundedSignal, timeout: config.timeoutMs },
        )
        .withResponse()
      return data
    }

  // Static path: a built-in provider, or a generic provider with no credential
  // resolver. The generic provider uses `apiKeyEnv`/`baseURL` and fails closed
  // when either is missing.
  if (generic === undefined || resolveCredentials === undefined) {
    let apiKey: string | undefined
    let baseURL: string | undefined
    if (generic !== undefined) {
      apiKey = resolveConfigReference(
        generic.apiKeyEnv === undefined ? undefined : process.env[generic.apiKeyEnv],
      )
      baseURL = generic.baseURL
      if (baseURL === undefined) {
        throw new Error(
          `Missing baseURL for System One provider "${providerID}" (reviewer ${config.model})`,
        )
      }
    } else {
      apiKey = process.env[builtinKeyEnv!]?.trim()
      baseURL = builtinBaseURL
    }
    if (!apiKey) {
      throw new Error(
        generic !== undefined
          ? `Missing apiKeyEnv for System One provider "${providerID}" (reviewer ${config.model})`
          : `Missing ${builtinKeyEnv} for System One reviewer ${config.model}`,
      )
    }
    return invokeWith(buildClient(apiKey, baseURL))
  }

  // Async generic path: resolve credentials per review from the host provider
  // config, falling back to `apiKeyEnv`. Cache the client by (apiKey, baseURL).
  let cachedClient: TypeSafeClient | undefined
  let cachedKey: string | undefined
  let cachedBaseURL: string | undefined
  return async (state, signal) => {
    const credentials = await resolveCredentials(providerID)
    const apiKey =
      resolveConfigReference(credentials?.apiKey) ??
      resolveConfigReference(
        generic.apiKeyEnv === undefined ? undefined : process.env[generic.apiKeyEnv],
      )
    if (!apiKey) {
      throw new Error(
        `Missing credentials for System One provider "${providerID}" (reviewer ${config.model})`,
      )
    }
    const rawBaseURL = resolveConfigReference(generic.baseURL ?? credentials?.baseURL)
    if (rawBaseURL === undefined) {
      throw new Error(
        `Missing base URL for System One provider "${providerID}" (reviewer ${config.model})`,
      )
    }
    const baseURL = normalizeSystemOneBaseURL(rawBaseURL, generic.allowInsecureHTTP === true)
    if (baseURL === undefined) {
      throw new Error(
        `Invalid base URL for System One provider "${providerID}" (reviewer ${config.model})`,
      )
    }
    if (cachedClient === undefined || cachedKey !== apiKey || cachedBaseURL !== baseURL) {
      cachedClient = buildClient(apiKey, baseURL)
      cachedKey = apiKey
      cachedBaseURL = baseURL
    }
    return invokeWith(cachedClient)(state, signal)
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
  ): Promise<ReviewExecutionResult> {
    const job = this.runReview(envelope, attempt, escalation).finally(() => this.jobs.delete(job))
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
        (this.invoke ?? createSystemOneInvoker(this.config, undefined, this.resolveCredentials))(
          state,
          attempt.signal,
        ),
      )
      const parsed = parseSystemOneReview(response, this.config)
      if (!parsed) {
        return applyEscalationDisposition(
          {
            kind: "escalate",
            reason: "System One reviewer returned a missing, invalid, or ambiguous decision.",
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
