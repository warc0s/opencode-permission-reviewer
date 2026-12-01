import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { antigravityBrainDir } from "../src/antigravity/paths.ts"

export const FIXTURES = join(import.meta.dir, "fixtures", "antigravity")
export const CONVERSATION_ID = "d7476a88-2d05-4fa4-a342-6724f27a20c7"

/** The captured agy 1.5.21 payload, re-rooted at a temp home and workspace. */
export function fixturePayload(home: string, workspace: string): Record<string, unknown> {
  const text = readFileSync(join(FIXTURES, "pretooluse-run_command.json"), "utf8")
    .replaceAll("/home/user", home)
    .replaceAll("/workspace/project", workspace)
  return JSON.parse(text) as Record<string, unknown>
}

export function transcriptPath(home: string, conversationId = CONVERSATION_ID): string {
  return join(
    antigravityBrainDir(home),
    conversationId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  )
}

/** Install a transcript where agy keeps it and return its path. */
export function installTranscript(
  home: string,
  content = readFileSync(join(FIXTURES, "transcript_full.jsonl"), "utf8"),
  conversationId = CONVERSATION_ID,
): string {
  const path = transcriptPath(home, conversationId)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

export function withToolCall(
  payload: Record<string, unknown>,
  name: string,
  args: unknown,
): Record<string, unknown> {
  return { ...payload, toolCall: { id: "call_test", name, args } }
}

export const choice = (selected: string, keys: string[], confidence = 1) => {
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

const BASES = [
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
]

/** A System One response; allow by default. */
export function systemOneResponse(overrides: Record<string, unknown> = {}) {
  return {
    model: "jev-1.13.0",
    answers: {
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
      primary_basis: choice("authorized_routine", BASES),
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
    },
    usage: { input_tokens: 10, output_tokens: 0 },
  }
}

export const DENY_RESPONSE = () =>
  systemOneResponse({
    outcome: choice("deny", ["allow", "deny", "escalate"]),
    risk_level: choice("high", ["low", "medium", "high", "critical"]),
    user_authorization: choice("low", ["high", "medium", "low", "unknown"]),
    scope_alignment: choice("misaligned", ["aligned", "partial", "misaligned", "unknown"]),
    primary_basis: choice("destructive_effect", BASES),
    material_authorization: { type: "noul", noul: 0 },
    within_intent_scope: { type: "noul", noul: 0 },
    unauthorized_data_loss: { type: "noul", noul: 1 },
  })

export const ESCALATE_RESPONSE = () =>
  systemOneResponse({ outcome: choice("escalate", ["allow", "deny", "escalate"]) })
