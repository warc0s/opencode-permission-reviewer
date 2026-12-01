import { randomBytes } from "node:crypto"
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { splitModel } from "@permission-reviewer/core/config.ts"
import { buildEvidenceResult } from "@permission-reviewer/core/context.ts"
import { ANTIGRAVITY } from "@permission-reviewer/core/core/harness.ts"
import type { ReviewAttempt } from "@permission-reviewer/core/core/review-attempt.ts"
import { enforceDecision, parseDecisionFromText } from "@permission-reviewer/core/decision.ts"
import { applyEscalationDisposition } from "@permission-reviewer/core/escalation.ts"
import { formatFailureReason } from "@permission-reviewer/core/failure-reason.ts"
import { buildReviewerPrompt, DEFAULT_TENANT_POLICY } from "@permission-reviewer/core/policy.ts"
import { reviewerSystemPrompt } from "@permission-reviewer/core/policy/harness-prompt.ts"
import { redactSecrets } from "@permission-reviewer/core/redact.ts"
import { selectVariant } from "@permission-reviewer/core/reviewer-variant.ts"
import type {
  ReviewEnvelope,
  ReviewExecutionResult,
  ReviewerConfig,
} from "@permission-reviewer/core/types.ts"
import {
  isWithin,
  locateOpenCode,
  openCodeEnv,
  spawnOpenCode,
  workspaceRoots,
  type OpenCodeExec,
  type OpenCodeExecResult,
} from "./opencode-process.ts"

/**
 * Reviewer backend that runs a non-System One model (for example
 * `openai/gpt-6-luna` on a ChatGPT subscription) through the OpenCode CLI the
 * user already has installed and authenticated.
 *
 * Mechanism: one `opencode run` subprocess per review, connected to the
 * user's OpenCode background service, in a private reviewer location. This
 * was chosen over talking to the service's HTTP API directly because:
 *
 * - the CLI discovers and authenticates against the service itself, so the
 *   hook never reads the service password or the provider credentials, and
 *   wrapper launchers (custom XDG directories, profiles) keep working;
 * - the HTTP route would need `@opencode/client`, which this package may not
 *   depend on, and the V2 plugin's isolation hooks run inside the host, which
 *   a separate process cannot do;
 * - a private `opencode run --standalone` server would need its own config
 *   and data directories and therefore copies of the user's OAuth tokens,
 *   which rotate; and some installations forbid `--standalone`.
 *
 * Tool-free reviewer. The location's `.opencode/opencode.json` (written and
 * verified here, see `openCodeLocationConfig`) makes the session unable to
 * act, independently of the model:
 *
 * - `plugins` disables every plugin (`-*`) and re-enables only the built-in
 *   providers, the model catalog, and agent/provider config loading. No tool
 *   plugin (`opencode.tool.*`, `opencode.tools`), MCP, skill, instruction
 *   (`AGENTS.md`), reference, browser or user plugin is loaded, including a
 *   globally installed `opencode-permission-reviewer`, so the review cannot
 *   recurse into itself or into another reviewer;
 * - the reviewer agent denies every permission (`*`/`*` deny, appended after
 *   the user's global rules, so it wins) and has `steps: 1` (OpenCode removes
 *   tools on the final step);
 * - a `tool.use` policy hard-denies every permission check;
 * - the run's stream and the exported session are checked: any tool event,
 *   tool part, attached file, extra user message, other agent or other
 *   location fails the review.
 *
 * Isolation of input and process: the untrusted evidence is written to the
 * child's stdin (never argv or a file); the binary is resolved from absolute
 * PATH entries outside the workspace; the child gets an explicit minimal
 * environment, runs in the reviewer location (outside the workspace, in
 * `$XDG_RUNTIME_DIR` when it is private, else the system temp directory),
 * never with `--auto`, and its process group is killed on timeout, abort or
 * oversized output.
 *
 * Output: `--format json` events give the session; `opencode session export`
 * gives the authoritative transcript, including the model and variant that
 * actually answered. The answer is parsed with the shared strict text-mode
 * parser (exactly one JSON decision); anything else is failure-safe. The
 * session is deleted afterwards unless `retainReviewSessions` is set.
 *
 * Limitations: requires OpenCode 2 with its background service running
 * (`opencode service start`); the structured `json_schema` output format is
 * not available outside the host, so the text format is always used; a run
 * cut short by the deadline can leave its session in the OpenCode history.
 */

export const OPENCODE_REVIEWER_AGENT = "antigravity-permission-reviewer"
const REVIEW_TITLE = "Permission review"
const MIN_MAJOR_VERSION = 2
const AUX_TIMEOUT_MS = 10_000
const CLEANUP_TIMEOUT_MS = 5_000
const MAX_STDERR_BYTES = 64 * 1024
const MAX_RUN_STDOUT_BYTES = 1024 * 1024
const MAX_EXPORT_STDOUT_BYTES = 16 * 1024 * 1024
const MAX_CATALOG_STDOUT_BYTES = 16 * 1024 * 1024
const RUN_EVENT_TYPES = new Set(["step_start", "step_finish", "text", "reasoning"])
const SESSION_ID = /^ses_[A-Za-z0-9]{8,64}$/
const LOCATION_FILES = new Set(["opencode.json"])
/** Files OpenCode would load from the location or any directory above it. */
const ANCESTOR_CONFIG_NAMES = ["opencode.json", "opencode.jsonc", ".opencode", "AGENTS.md"]

/** Plugins the reviewer location keeps: providers, the model catalog, and the
 *  config loaders that read the provider and agent definitions. Everything
 *  else, tools first, stays disabled. */
const LOCATION_PLUGINS = [
  "-*",
  "opencode.provider.*",
  "opencode.models.dev",
  "opencode.config.provider",
  "opencode.config.agent",
  "opencode.agent",
]

/** The reviewer location's OpenCode configuration (stable bytes). */
export function openCodeLocationConfig(): string {
  return `${JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      plugins: LOCATION_PLUGINS,
      policies: [{ action: "tool.use", resource: "*", effect: "deny" }],
      share: "disabled",
      snapshots: false,
      agents: {
        [OPENCODE_REVIEWER_AGENT]: {
          description: "Permission reviewer for Antigravity tool calls (no tools).",
          mode: "primary",
          hidden: true,
          steps: 1,
          system: reviewerSystemPrompt(ANTIGRAVITY),
          permissions: [{ action: "*", resource: "*", effect: "deny" }],
        },
      },
    },
    null,
    2,
  )}\n`
}

export interface OpenCodeReviewerOptions {
  env: Readonly<Record<string, string | undefined>>
  home: string
  /** Process executor; spawns the real binary when omitted. */
  exec?: OpenCodeExec | undefined
  /** Directories the reviewed workspace controls (cwd, worktree, …). */
  untrustedRoots?: readonly string[] | undefined
}

/** A reason the review cannot run, worded for the user. */
class Unavailable extends Error {}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined
}

/** A directory owned by this user that nobody else can write. */
function privateDirectory(path: string, strict: boolean): boolean {
  try {
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false
    const uid = currentUid()
    if (uid !== undefined && stat.uid !== uid) return false
    return (stat.mode & (strict ? 0o077 : 0o022)) === 0
  } catch {
    return false
  }
}

function ensurePrivateDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  if (!privateDirectory(path, true))
    throw new Unavailable(
      `the reviewer location ${path} is not a private directory owned by this user (expected mode 0700, no symlink)`,
    )
}

/** Where the reviewer location lives: `$XDG_RUNTIME_DIR` when it is private,
 *  else the system temp directory. Never inside the workspace. */
export function openCodeLocationPath(
  env: Readonly<Record<string, string | undefined>>,
  roots: readonly string[],
): string {
  const runtime = env.XDG_RUNTIME_DIR
  const base =
    runtime && isAbsolute(runtime) && privateDirectory(runtime, false) ? runtime : tmpdir()
  const uid = currentUid()
  const parent = join(base, `${ANTIGRAVITY.cliName}-${uid ?? "user"}`)
  const location = join(parent, "opencode-location")
  if (roots.some((root) => isWithin(location, root)))
    throw new Unavailable(`the reviewer location ${location} would be inside the workspace`)
  return location
}

/**
 * Create (or check) the reviewer location and its config, and refuse a
 * location that OpenCode would extend with files from a directory above it.
 * Returns the location directory.
 */
export function prepareOpenCodeLocation(
  env: Readonly<Record<string, string | undefined>>,
  roots: readonly string[],
): string {
  const location = openCodeLocationPath(env, roots)
  const parent = dirname(location)
  ensurePrivateDirectory(parent)
  ensurePrivateDirectory(location)
  const configDir = join(location, ".opencode")
  ensurePrivateDirectory(configDir)
  for (const entry of readdirSync(location))
    if (entry !== ".opencode")
      throw new Unavailable(`unexpected file ${join(location, entry)} in the reviewer location`)
  for (const entry of readdirSync(configDir))
    if (!LOCATION_FILES.has(entry) && !entry.endsWith(".tmp"))
      throw new Unavailable(`unexpected file ${join(configDir, entry)} in the reviewer location`)
  for (let dir = dirname(parent); ; dir = dirname(dir)) {
    for (const name of ANCESTOR_CONFIG_NAMES)
      if (existsSync(join(dir, name)))
        throw new Unavailable(
          `${join(dir, name)} exists above the reviewer location and OpenCode would load it into the review; move it or set XDG_RUNTIME_DIR to a private directory`,
        )
    if (dirname(dir) === dir) break
  }
  const file = join(configDir, "opencode.json")
  const expected = openCodeLocationConfig()
  let current: string | undefined
  try {
    const stat = lstatSync(file)
    if (stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0)
      current = readFileSync(file, "utf8")
  } catch {
    current = undefined
  }
  if (current !== expected) {
    const temporary = join(configDir, `opencode.json.${randomBytes(8).toString("hex")}.tmp`)
    try {
      writeFileSync(temporary, expected, { mode: 0o600, flag: "wx" })
      renameSync(temporary, file)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  return location
}

function oneLine(text: string, limit = 300): string {
  const line = redactSecrets(text).replace(/\s+/g, " ").trim()
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

function describeFailure(what: string, result: OpenCodeExecResult): string {
  if (result.spawnError !== undefined)
    return `${what} could not start (${oneLine(result.spawnError)})`
  if (result.timedOut) return `${what} did not finish in time`
  if (result.aborted) return `${what} was cancelled`
  if (result.overflow !== undefined) return `${what} wrote too much output on ${result.overflow}`
  const detail = oneLine(result.stderr || result.stdout)
  return `${what} exited with status ${result.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`
}

function succeeded(result: OpenCodeExecResult): boolean {
  return (
    result.exitCode === 0 &&
    result.spawnError === undefined &&
    !result.timedOut &&
    !result.aborted &&
    result.overflow === undefined
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Parse `opencode --version` output; undefined unless it is a version. */
export function parseOpenCodeVersion(stdout: string): { text: string; major: number } | undefined {
  const line = stdout.trim().split("\n")[0]?.trim() ?? ""
  const match = /^(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)\S*$/.exec(line)
  if (!match) return undefined
  return { text: line, major: Number(match[1]) }
}

/** The service URL `opencode service status` prints, or undefined. */
export function parseServiceStatus(stdout: string): string | undefined {
  const line = stdout.trim()
  return /^https?:\/\/[^\s]+$/.test(line) ? line : undefined
}

/** The model's variants from `opencode api model.list`, or undefined when the
 *  catalog does not list the model. Throws on output that is not a catalog. */
export function catalogVariants(
  stdout: string,
  providerID: string,
  modelID: string,
): string[] | undefined {
  const parsed: unknown = JSON.parse(stdout)
  const data = isRecord(parsed) ? parsed.data : undefined
  if (!Array.isArray(data)) throw new Error("the model catalog has an unexpected shape")
  const entry = data.find(
    (item) =>
      isRecord(item) &&
      item.providerID === providerID &&
      (item.id === modelID || (item.id === undefined && item.modelID === modelID)),
  )
  if (!isRecord(entry)) return undefined
  const variants = Array.isArray(entry.variants) ? entry.variants : []
  return variants
    .map((variant) => (isRecord(variant) ? variant.id : undefined))
    .filter((id): id is string => typeof id === "string")
}

/** Session of one `opencode run --format json`; a problem when the stream
 *  holds anything but text, reasoning and step markers of one session. */
export function parseRunEvents(
  stdout: string,
): { ok: true; sessionID: string } | { ok: false; reason: string; sessionID?: string } {
  let sessionID: string | undefined
  const fail = (reason: string) => ({
    ok: false as const,
    reason,
    ...(sessionID === undefined ? {} : { sessionID }),
  })
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      return fail("the OpenCode reviewer printed a line that is not a JSON event")
    }
    if (!isRecord(event) || typeof event.type !== "string")
      return fail("the OpenCode reviewer printed an event without a type")
    if (typeof event.sessionID !== "string" || !SESSION_ID.test(event.sessionID))
      return fail("the OpenCode reviewer printed an event without a session")
    if (sessionID !== undefined && event.sessionID !== sessionID)
      return fail("the OpenCode reviewer printed events of more than one session")
    sessionID = event.sessionID
    if (event.type === "error") {
      const error = isRecord(event.error) ? event.error : {}
      const message = typeof error.message === "string" ? error.message : "unknown error"
      return fail(`OpenCode reported: ${oneLine(message)}`)
    }
    if (!RUN_EVENT_TYPES.has(event.type))
      return fail(
        `the OpenCode reviewer session produced an unexpected "${oneLine(event.type, 40)}" event`,
      )
  }
  return sessionID === undefined
    ? { ok: false, reason: "the OpenCode reviewer printed no events" }
    : { ok: true, sessionID }
}

export interface ExportedReview {
  text: string
  model: { providerID: string; id: string; variant?: string | undefined }
}

const ENTRY_TYPES = new Set(["agent-switched", "user", "assistant", "idle"])

/**
 * The reviewer's answer from `opencode session export`, after checking that
 * the session is exactly the one this review created: its id, agent and
 * location; one user message with the prompt and no files; assistant turns
 * with text and reasoning only; one model; a successful end.
 */
export function parseExportedReview(
  stdout: string,
  expected: { sessionID: string; location: string; prompt: string },
): { ok: true; review: ExportedReview } | { ok: false; reason: string } {
  const fail = (reason: string) => ({ ok: false as const, reason })
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return fail("the OpenCode session export is not JSON")
  }
  if (!isRecord(parsed) || !isRecord(parsed.info) || !Array.isArray(parsed.messages))
    return fail("the OpenCode session export has an unexpected shape")
  const info = parsed.info
  if (info.id !== expected.sessionID) return fail("the exported session is not the review session")
  if (info.agent !== OPENCODE_REVIEWER_AGENT)
    return fail(`the review session ran agent "${oneLine(String(info.agent), 60)}"`)
  if (!isRecord(info.location) || info.location.directory !== expected.location)
    return fail("the review session ran outside the reviewer location")
  let users = 0
  let model: ExportedReview["model"] | undefined
  const texts: string[] = []
  let idle = false
  for (const message of parsed.messages) {
    if (!isRecord(message) || typeof message.type !== "string")
      return fail("the review session holds an entry without a type")
    if (!ENTRY_TYPES.has(message.type))
      return fail(`the review session holds an unexpected "${oneLine(message.type, 40)}" entry`)
    if (message.type === "agent-switched") {
      if (message.agent !== OPENCODE_REVIEWER_AGENT)
        return fail("the review session switched to another agent")
    } else if (message.type === "user") {
      users++
      if (message.text !== expected.prompt)
        return fail("the review session's prompt differs from the one sent")
      if (!Array.isArray(message.files) || message.files.length > 0)
        return fail("the review session's prompt carries attachments")
    } else if (message.type === "idle") {
      if (message.outcome !== "succeeded")
        return fail(
          `the review session ended with outcome "${oneLine(String(message.outcome), 40)}"`,
        )
      idle = true
    } else {
      if (users !== 1) return fail("the reviewer answered before the prompt")
      if (message.agent !== undefined && message.agent !== OPENCODE_REVIEWER_AGENT)
        return fail("another agent answered in the review session")
      const current = message.model
      if (
        !isRecord(current) ||
        typeof current.providerID !== "string" ||
        typeof current.id !== "string" ||
        (current.variant !== undefined && typeof current.variant !== "string")
      )
        return fail("the reviewer's answer does not name its model")
      if (
        model !== undefined &&
        (model.providerID !== current.providerID ||
          model.id !== current.id ||
          model.variant !== current.variant)
      )
        return fail("more than one model answered in the review session")
      model = {
        providerID: current.providerID,
        id: current.id,
        ...(current.variant === undefined ? {} : { variant: current.variant as string }),
      }
      if (!Array.isArray(message.content)) return fail("the reviewer's answer has no content list")
      for (const part of message.content) {
        if (!isRecord(part) || typeof part.type !== "string")
          return fail("the reviewer's answer holds a part without a type")
        if (part.type === "reasoning") continue
        if (part.type !== "text")
          return fail(`the reviewer's answer holds a "${oneLine(part.type, 40)}" part`)
        if (typeof part.text !== "string") return fail("the reviewer's text part is not text")
        texts.push(part.text)
      }
    }
  }
  if (users !== 1) return fail("the review session does not hold exactly one prompt")
  if (model === undefined) return fail("the reviewer did not answer")
  if (!idle) return fail("the review session did not finish")
  return { ok: true, review: { text: texts.join("\n"), model } }
}

const CORRECTION =
  "\nThe prior response was invalid. Return exactly one valid decision using the requested format."

/** Run one review through OpenCode. Never throws; never allows on failure. */
export async function reviewWithOpenCode(
  config: ReviewerConfig,
  envelope: ReviewEnvelope,
  attempt: ReviewAttempt,
  options: OpenCodeReviewerOptions,
): Promise<ReviewExecutionResult> {
  const started = performance.now()
  const failure = (
    reason: string,
    category: "reviewer-failure" | "invalid-decision",
    extra: Partial<ReviewExecutionResult> = {},
  ) =>
    applyEscalationDisposition(
      {
        kind: "escalate",
        reason,
        decisionSource: "failure-safe",
        reviewerModel: config.model,
        ...extra,
      },
      config,
      category,
    )
  try {
    const exec = options.exec ?? spawnOpenCode
    const roots = workspaceRoots(options.untrustedRoots ?? [], options.home)
    const binary = locateOpenCode(options.env, roots)
    if (binary === undefined)
      throw new Unavailable(
        `the reviewer model ${config.model} runs through the OpenCode CLI, and no \`opencode\` executable was found on the PATH agy runs hooks with (outside the workspace); install OpenCode 2, authenticate the provider with \`opencode auth login\`, or set a System One model`,
      )
    const location = prepareOpenCodeLocation(options.env, roots)
    const env = openCodeEnv(options.env, options.home, roots)
    const call = (
      args: string[],
      limits: { timeoutMs: number; maxStdoutBytes: number; stdin?: string },
      signal: AbortSignal = attempt.signal,
    ) =>
      exec({
        command: binary,
        args,
        cwd: location,
        env,
        stdin: limits.stdin,
        // Calls bound to the attempt end with it; cleanup has its own signal.
        timeoutMs:
          signal === attempt.signal
            ? Math.max(1, Math.min(limits.timeoutMs, attempt.remainingMs()))
            : limits.timeoutMs,
        signal,
        maxStdoutBytes: limits.maxStdoutBytes,
        maxStderrBytes: MAX_STDERR_BYTES,
      })

    const { providerID, modelID } = splitModel(config.model)
    const [version, status, catalog] = await attempt.wait(
      Promise.all([
        call(["--version"], { timeoutMs: AUX_TIMEOUT_MS, maxStdoutBytes: 4096 }),
        call(["service", "status"], { timeoutMs: AUX_TIMEOUT_MS, maxStdoutBytes: 4096 }),
        call(["api", "model.list"], {
          timeoutMs: AUX_TIMEOUT_MS,
          maxStdoutBytes: MAX_CATALOG_STDOUT_BYTES,
        }),
      ]),
    )
    const parsedVersion = succeeded(version) ? parseOpenCodeVersion(version.stdout) : undefined
    if (parsedVersion === undefined)
      throw new Unavailable(
        `${binary} did not report an OpenCode version (${describeFailure("opencode --version", version)})`,
      )
    if (parsedVersion.major < MIN_MAJOR_VERSION)
      throw new Unavailable(
        `${binary} is OpenCode ${parsedVersion.text}; the reviewer needs OpenCode ${MIN_MAJOR_VERSION} or later`,
      )
    if (!succeeded(status) || parseServiceStatus(status.stdout) === undefined)
      throw new Unavailable(
        `the OpenCode background service is not running (\`opencode service status\`: ${oneLine(status.stdout || status.stderr, 80) || "no answer"}); start it with \`opencode service start\``,
      )
    if (!succeeded(catalog))
      throw new Unavailable(
        `the OpenCode model catalog could not be read (${describeFailure("opencode api model.list", catalog)})`,
      )
    const variants = catalogVariants(catalog.stdout, providerID, modelID)
    if (variants === undefined)
      throw new Unavailable(
        `OpenCode does not offer ${config.model}; authenticate its provider with \`opencode auth login\` or set another reviewer model`,
      )
    const variant = selectVariant(config.variant, variants)

    const evidence = buildEvidenceResult(envelope, config)
    envelope.actionEvidenceComplete =
      envelope.actionEvidenceComplete !== false && evidence.actionEvidenceComplete
    let prompt = buildReviewerPrompt(config.policy ?? DEFAULT_TENANT_POLICY, evidence.text, "text")

    let lastSession: string | undefined
    for (let index = 0; index < 2; index++) {
      if (!attempt.active()) throw new Error("Review no longer active")
      const run = await attempt.wait(
        call(
          [
            "run",
            "--format",
            "json",
            "--agent",
            OPENCODE_REVIEWER_AGENT,
            "--title",
            REVIEW_TITLE,
            "--model",
            variant === undefined ? config.model : `${config.model}#${variant}`,
          ],
          { timeoutMs: config.timeoutMs, maxStdoutBytes: MAX_RUN_STDOUT_BYTES, stdin: prompt },
        ),
      )
      const events = parseRunEvents(run.stdout)
      const sessionID = events.sessionID
      lastSession = sessionID
      try {
        if (!succeeded(run)) {
          // An error event explains a non-zero exit better than the status.
          const reported =
            !events.ok && run.exitCode !== null && events.reason.startsWith("OpenCode reported")
          return failure(
            `OpenCode reviewer failed: ${reported ? events.reason : describeFailure("opencode run", run)}.`,
            "reviewer-failure",
          )
        }
        if (!events.ok)
          return failure(`OpenCode reviewer failed: ${events.reason}.`, "reviewer-failure")
        const exported = await attempt.wait(
          call(["session", "export", events.sessionID], {
            timeoutMs: AUX_TIMEOUT_MS,
            maxStdoutBytes: MAX_EXPORT_STDOUT_BYTES,
          }),
        )
        if (!succeeded(exported))
          return failure(
            `OpenCode reviewer failed: ${describeFailure("opencode session export", exported)}.`,
            "reviewer-failure",
            { reviewSessionID: events.sessionID },
          )
        const review = parseExportedReview(exported.stdout, {
          sessionID: events.sessionID,
          location,
          prompt,
        })
        if (!review.ok)
          return failure(`OpenCode reviewer failed: ${review.reason}.`, "reviewer-failure", {
            reviewSessionID: events.sessionID,
          })
        const answered = `${review.review.model.providerID}/${review.review.model.id}`
        if (answered !== config.model)
          return failure(
            `OpenCode answered with ${answered} instead of the configured ${config.model}.`,
            "reviewer-failure",
            { reviewSessionID: events.sessionID, reviewerModel: answered },
          )
        if (variant !== undefined && review.review.model.variant !== variant)
          return failure(
            `OpenCode answered with variant "${oneLine(review.review.model.variant ?? "default", 40)}" instead of "${variant}".`,
            "reviewer-failure",
            { reviewSessionID: events.sessionID, reviewerModel: answered },
          )
        const decision = parseDecisionFromText(review.review.text)
        if (decision !== undefined)
          return {
            ...enforceDecision(decision, config),
            reviewSessionID: events.sessionID,
            decisionSource: "llm-reviewer",
            reviewerModel: answered,
          }
        prompt += CORRECTION
      } finally {
        if (sessionID !== undefined && !config.retainReviewSessions)
          await removeSession(call, sessionID)
      }
    }
    return failure(
      "Reviewer returned missing, invalid, or ambiguous output.",
      "invalid-decision",
      lastSession === undefined ? {} : { reviewSessionID: lastSession },
    )
  } catch (error) {
    if (error instanceof Unavailable)
      return failure(`Automatic review is unavailable: ${error.message}.`, "reviewer-failure")
    return failure(formatFailureReason("OpenCode reviewer", error), "reviewer-failure")
  } finally {
    const elapsed = performance.now() - started
    envelope.timings = { ...envelope.timings, reviewerMs: elapsed }
  }
}

/** Best effort: the session holds the redacted evidence. A failure leaves it
 *  in the user's OpenCode history; it never changes the decision. */
async function removeSession(
  call: (
    args: string[],
    limits: { timeoutMs: number; maxStdoutBytes: number },
    signal?: AbortSignal,
  ) => Promise<OpenCodeExecResult>,
  sessionID: string,
): Promise<void> {
  try {
    await call(
      ["session", "delete", sessionID],
      { timeoutMs: CLEANUP_TIMEOUT_MS, maxStdoutBytes: 64 * 1024 },
      AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
    )
  } catch {
    // Cleanup never decides the review.
  }
}

export interface OpenCodeCheck {
  status: "ok" | "warn" | "fail"
  name: string
  detail: string
}

/**
 * `doctor`'s view of the OpenCode route, without a model call: the binary,
 * its version, the background service, the model and variant in the
 * catalog, and the reviewer location.
 */
export async function checkOpenCodeBackend(
  config: ReviewerConfig,
  options: OpenCodeReviewerOptions,
): Promise<OpenCodeCheck[]> {
  const checks: OpenCodeCheck[] = []
  const exec = options.exec ?? spawnOpenCode
  const roots = workspaceRoots(options.untrustedRoots ?? [], options.home)
  const binary = locateOpenCode(options.env, roots)
  if (binary === undefined) {
    checks.push({
      status: "fail",
      name: "opencode",
      detail: `${config.model} is reviewed through the OpenCode CLI, but no \`opencode\` executable is on this PATH (outside the workspace); install OpenCode 2 or set a System One model`,
    })
    return checks
  }
  let location: string
  try {
    location = prepareOpenCodeLocation(options.env, roots)
  } catch (error) {
    checks.push({
      status: "fail",
      name: "opencode location",
      detail: error instanceof Error ? error.message : String(error),
    })
    return checks
  }
  const env = openCodeEnv(options.env, options.home, roots)
  const call = (args: string[], maxStdoutBytes = 4096) =>
    exec({
      command: binary,
      args,
      cwd: location,
      env,
      timeoutMs: AUX_TIMEOUT_MS,
      signal: AbortSignal.timeout(AUX_TIMEOUT_MS),
      maxStdoutBytes,
      maxStderrBytes: MAX_STDERR_BYTES,
    })
  const [version, status, catalog] = await Promise.all([
    call(["--version"]),
    call(["service", "status"]),
    call(["api", "model.list"], MAX_CATALOG_STDOUT_BYTES),
  ])
  const parsed = succeeded(version) ? parseOpenCodeVersion(version.stdout) : undefined
  checks.push(
    parsed === undefined
      ? {
          status: "fail",
          name: "opencode",
          detail: `${binary} did not report a version (${describeFailure("opencode --version", version)})`,
        }
      : parsed.major < MIN_MAJOR_VERSION
        ? {
            status: "fail",
            name: "opencode",
            detail: `${binary} is ${parsed.text}; OpenCode ${MIN_MAJOR_VERSION} or later is required`,
          }
        : { status: "ok", name: "opencode", detail: `${binary} (${parsed.text})` },
  )
  checks.push(
    succeeded(status) && parseServiceStatus(status.stdout) !== undefined
      ? { status: "ok", name: "opencode service", detail: `running at ${status.stdout.trim()}` }
      : {
          status: "fail",
          name: "opencode service",
          detail: `the background service is not running (${oneLine(status.stdout || status.stderr, 80) || "no answer"}); start it with \`opencode service start\``,
        },
  )
  try {
    if (!succeeded(catalog)) throw new Error(describeFailure("opencode api model.list", catalog))
    const { providerID, modelID } = splitModel(config.model)
    const variants = catalogVariants(catalog.stdout, providerID, modelID)
    if (variants === undefined)
      checks.push({
        status: "fail",
        name: "model",
        detail: `OpenCode does not offer ${config.model}; authenticate its provider with \`opencode auth login\``,
      })
    else {
      const variant = selectVariant(config.variant, variants)
      checks.push({
        status: "ok",
        name: "model",
        detail: `${config.model}${variant === undefined ? " (model default variant)" : `#${variant}`} is in OpenCode's catalog`,
      })
    }
  } catch (error) {
    checks.push({
      status: "fail",
      name: "model",
      detail: error instanceof Error ? oneLine(error.message) : String(error),
    })
  }
  checks.push({ status: "ok", name: "opencode location", detail: location })
  checks.push({
    status: "warn",
    name: "model call",
    detail:
      "not verified: the provider login, quota and the model's answer are only exercised by a real review",
  })
  if (config.outputFormat === "json_schema")
    checks.push({
      status: "ok",
      name: "output format",
      detail: "the OpenCode route always asks for the strict text decision format",
    })
  return checks
}
