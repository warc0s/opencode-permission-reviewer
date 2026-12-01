import { isAbsolute, resolve } from "node:path"
import { z } from "zod"

/** Cap on the raw hook input. agy sends one JSON object per tool call; the
 *  largest legitimate payloads are file writes, which carry the whole file
 *  content. Anything above the cap is rejected before parsing. */
export const MAX_HOOK_INPUT_BYTES = 4 * 1024 * 1024

/** Cap on the serialized tool arguments, the same bound OpenCode V2 applies to
 *  the pending action snapshot. */
export const MAX_TOOL_ARGS_CHARS = 1_000_000

const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((path) => isAbsolute(path) && !path.includes("\0"), "must be an absolute path")
  .transform((path) => resolve(path))

const optionalText = (max: number) => z.string().max(max).optional()

/** The PreToolUse payload of agy 1.5.x. Every field is untrusted evidence:
 *  the schema only guarantees shapes and bounds, never that the values are
 *  true. Unknown fields are dropped. */
const HookPayloadSchema = z.object({
  hookEventName: z.literal("PreToolUse"),
  conversationId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, "must be a plain conversation identifier"),
  cwd: absolutePath,
  workspacePaths: z.array(absolutePath).max(64).optional(),
  transcriptPath: optionalText(4096),
  artifactDirectoryPath: optionalText(4096),
  modelName: optionalText(256),
  lastUserInput: optionalText(MAX_HOOK_INPUT_BYTES),
  stepIdx: z.number().int().nonnegative().optional(),
  toolCall: z.object({
    id: z.string().max(512).optional(),
    name: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[\x21-\x7e]+$/, "must be printable ASCII without spaces"),
    args: z.unknown().optional(),
  }),
})

export type HookPayload = z.infer<typeof HookPayloadSchema>

export type ParsedHookPayload =
  | {
      ok: true
      payload: HookPayload
      /** Decoded tool arguments (always a plain object). */
      args: Record<string, unknown>
      /** False when agy sent no arguments at all. */
      argsPresent: boolean
    }
  | { ok: false; reason: string }

/** Parse and validate the raw hook input. Never throws. */
export function parseHookPayload(text: string): ParsedHookPayload {
  try {
    if (Buffer.byteLength(text, "utf8") > MAX_HOOK_INPUT_BYTES)
      return { ok: false, reason: `hook input exceeds ${MAX_HOOK_INPUT_BYTES} bytes` }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return { ok: false, reason: "hook input is not valid JSON" }
    }
    const parsed = HookPayloadSchema.safeParse(raw)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const where = issue?.path.length ? issue.path.join(".") : "payload"
      return {
        ok: false,
        reason: `invalid hook payload at ${where}: ${issue?.message ?? "invalid"}`,
      }
    }
    const payload = parsed.data
    if (payload.toolCall.args === undefined || payload.toolCall.args === null)
      return { ok: true, payload, args: {}, argsPresent: false }
    const args = decodeToolArgs(payload.toolCall.args)
    if (args === undefined)
      return { ok: false, reason: "invalid hook payload at toolCall.args: expected an object" }
    if (JSON.stringify(args).length > MAX_TOOL_ARGS_CHARS)
      return { ok: false, reason: "tool arguments exceed the evidence size limit" }
    return { ok: true, payload, args, argsPresent: true }
  } catch (error) {
    return {
      ok: false,
      reason: `hook input could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** Tool arguments as a plain object. Older agy builds sent the arguments as a
 *  JSON-encoded string; both forms are accepted. Anything else (an array, a
 *  scalar, a string that does not hold an object) is rejected. */
export function decodeToolArgs(value: unknown): Record<string, unknown> | undefined {
  let decoded = value
  if (typeof decoded === "string") {
    try {
      decoded = JSON.parse(decoded)
    } catch {
      return undefined
    }
  }
  return isPlainObject(decoded) ? decoded : undefined
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
