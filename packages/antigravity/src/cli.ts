#!/usr/bin/env bun
/**
 * `antigravity-permission-reviewer`: the permission reviewer for Antigravity
 * CLI (agy).
 *
 *   hook       the PreToolUse entry agy runs (JSON on stdin, decision on stdout)
 *   init       register the hook in agy's hooks.json (idempotent)
 *   uninstall  remove only the reviewer's registration
 *   doctor     check registration, config, model, API key or OpenCode, and agy
 *   script     print a hash-checked SSH command for a local script
 */
import { spawn, type ChildProcess } from "node:child_process"
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  statSync,
  writeSync,
} from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { isSystemOneReviewerModel, reviewBudgetMs } from "@permission-reviewer/core/config.ts"
import {
  globalConfigPath,
  loadResolvedConfig,
  sharedConfigPath,
} from "@permission-reviewer/core/config/loader.ts"
import { ANTIGRAVITY } from "@permission-reviewer/core/core/harness.ts"
import { redactSecrets } from "@permission-reviewer/core/redact.ts"
import { includeEvidenceFile } from "@permission-reviewer/core/ssh-evidence.ts"
import { systemOneApiKeyName } from "@permission-reviewer/core/system-one/backend.ts"
import type { ReviewerConfig } from "@permission-reviewer/core/types.ts"
import {
  renderVerifiedSshScriptCommand,
  VERIFIED_SCRIPT_LIMIT,
} from "@permission-reviewer/core/verified-ssh-script.ts"
import { emergencyDecision, serializeDecision, type HookDecision } from "./decision-codec.ts"
import {
  auditWatchdogDecision,
  decideHook,
  DEFAULT_HOOK_TIMEOUT_SECONDS,
  HOOK_SAFETY_MARGIN_MS,
  MAX_HOOK_TIMEOUT_SECONDS,
  WATCHDOG_LEAD_MS,
  type HookInput,
  type HookProgress,
} from "./hook.ts"
import { MAX_HOOK_INPUT_BYTES } from "./hook-payload.ts"
import {
  applyPlan,
  DEFAULT_MATCHER,
  findRegistration,
  HooksChangedError,
  matcherWarnings,
  planInstall,
  planUninstall,
  readHooksFile,
  registrationEntry,
  validateMatcher,
  type FoundRegistration,
  type HooksPlan,
} from "./hooks-config.ts"
import {
  globalHooksPath,
  HOOK_REGISTRATION_KEY,
  PROJECT_HOOK_DIRS,
  projectHooksPath,
  projectHooksPaths,
} from "./paths.ts"
import {
  locateOpenCode,
  spawnOpenCode,
  workspaceRoots,
  type OpenCodeExec,
} from "./opencode-process.ts"
import { checkOpenCodeBackend } from "./opencode-reviewer.ts"
import { KNOWN_RISK_TOOLS, uncoveredRiskTools } from "./tool-coverage.ts"

const NAME = ANTIGRAVITY.cliName

export interface CliIO {
  home: string
  env: Readonly<Record<string, string | undefined>>
  cwd: string
  stdout(text: string): void
  stderr(text: string): void
  /** Base command that runs this CLI (the hook command is derived from it). */
  selfCommand: string
  /** `agy --version`, or undefined when agy is not available. */
  agyVersion(): Promise<string | undefined>
  /** Runs `opencode` for doctor's checks of the OpenCode reviewer route. */
  openCodeExec: OpenCodeExec
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  if (argv[0] === "hook") await hookMain(argv.slice(1))
  else process.exit(await runCli(argv, processIO()))
}

// --- hook --------------------------------------------------------------------

/** Process wrapper around decideHook. Writes exactly one decision to stdout
 *  and exits 0; a watchdog answers (deny) if the review overruns agy's
 *  timeout, so agy never has to kill the process. A decision that cannot be
 *  written exits non-zero, which agy treats as a block. Diagnostics go to
 *  stderr only. */
async function hookMain(argv: string[]): Promise<void> {
  // Longest the watchdog's audit record may hold the exit, once its decision
  // is already on stdout (well inside WATCHDOG_LEAD_MS).
  const WATCHDOG_AUDIT_WAIT_MS = 500
  const startedAt = Math.min(Date.now(), Math.round(performance.timeOrigin))
  const log = (message: string, details?: unknown) =>
    console.error(`[${NAME}] ${message}`, details ?? "")
  let emitted = false
  const progress: HookProgress = {}
  const emit = (decision: HookDecision, after?: () => Promise<void>) => {
    if (emitted) return
    emitted = true
    if (stdoutIsDevNull() || !writeAll(1, serializeDecision(decision))) {
      log("the decision could not be written to stdout; exiting non-zero so agy blocks the call")
      process.exit(1)
    }
    if (after === undefined) process.exit(0)
    setTimeout(() => process.exit(0), WATCHDOG_AUDIT_WAIT_MS)
    void after().finally(() => process.exit(0))
  }
  const parsedArgs = parseHookArgs(argv)
  const timeoutSeconds = parsedArgs.ok ? parsedArgs.timeoutSeconds : DEFAULT_HOOK_TIMEOUT_SECONDS
  const watchdog = setTimeout(
    () => {
      const decision = emergencyDecision(
        "the review did not finish before the hook timeout; call blocked.",
      )
      emit(decision, () => auditWatchdogDecision(progress, decision, { startedAt, log }))
    },
    Math.max(500, timeoutSeconds * 1000 - startedAtDelay(startedAt) - WATCHDOG_LEAD_MS),
  )
  try {
    const input: HookInput = parsedArgs.ok
      ? await readBoundedInput(
          process.stdin,
          MAX_HOOK_INPUT_BYTES,
          Math.max(1_000, Math.min(10_000, timeoutSeconds * 1000 - HOOK_SAFETY_MARGIN_MS)),
        )
      : { ok: false, reason: parsedArgs.reason }
    const decision = await decideHook({
      input,
      home: homedir(),
      env: process.env,
      hookTimeoutSeconds: timeoutSeconds,
      startedAt,
      progress,
    })
    clearTimeout(watchdog)
    emit(decision)
  } catch (error) {
    clearTimeout(watchdog)
    log("hook failed", error instanceof Error ? error.message : String(error))
    emit(emergencyDecision("internal error while reviewing the tool call; call blocked."))
  }
}

function startedAtDelay(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

/** Bun reopens a closed stdout on /dev/null at start-up, so a write there
 *  "succeeds" while agy (or whoever closed it) reads nothing. agy always
 *  gives the hook a pipe. */
function stdoutIsDevNull(): boolean {
  try {
    const out = fstatSync(1)
    const devNull = statSync("/dev/null")
    return out.isCharacterDevice() && out.rdev === devNull.rdev
  } catch {
    return true
  }
}

/** Write all of `text` to `fd` synchronously. False when it cannot be written
 *  (closed descriptor, EPIPE, any other error). */
export function writeAll(
  fd: number,
  text: string,
  write: (fd: number, data: Buffer, offset: number, length: number) => number = writeSync,
): boolean {
  const data = Buffer.from(text, "utf8")
  let written = 0
  let retries = 0
  while (written < data.length) {
    try {
      written += write(fd, data, written, data.length - written)
    } catch (error) {
      // A non-blocking pipe that is momentarily full: wait briefly and retry.
      if ((error as { code?: unknown }).code === "EAGAIN" && retries++ < 1_000) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
        continue
      }
      return false
    }
  }
  return true
}

export function parseHookArgs(
  argv: string[],
): { ok: true; timeoutSeconds: number } | { ok: false; reason: string } {
  try {
    const { values } = parseArgs({
      args: argv,
      options: { "hook-timeout": { type: "string" } },
      strict: true,
      allowPositionals: false,
    })
    const raw = values["hook-timeout"]
    if (raw === undefined) return { ok: true, timeoutSeconds: DEFAULT_HOOK_TIMEOUT_SECONDS }
    const seconds = Number(raw)
    if (
      !/^\d+$/.test(raw) ||
      !Number.isInteger(seconds) ||
      seconds < 1 ||
      seconds > MAX_HOOK_TIMEOUT_SECONDS
    )
      return {
        ok: false,
        reason: `--hook-timeout must be a whole number of seconds (1-${MAX_HOOK_TIMEOUT_SECONDS})`,
      }
    return { ok: true, timeoutSeconds: seconds }
  } catch (error) {
    return {
      ok: false,
      reason: `invalid hook arguments (${error instanceof Error ? error.message : String(error)})`,
    }
  }
}

/** Read stdin up to `cap` bytes within `timeoutMs`. Oversized, late or
 *  non-UTF-8 input is an error, never a partial payload. */
export async function readBoundedInput(
  stream: AsyncIterable<Uint8Array | string>,
  cap: number,
  timeoutMs: number,
): Promise<HookInput> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<HookInput>((done) => {
    timer = setTimeout(
      () => done({ ok: false, reason: "the hook input was not received in time" }),
      timeoutMs,
    )
  })
  const read = (async (): Promise<HookInput> => {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of stream) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk)
      total += bytes.length
      if (total > cap) return { ok: false, reason: `the hook input exceeds ${cap} bytes` }
      chunks.push(bytes)
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
      return { ok: true, text }
    } catch {
      return { ok: false, reason: "the hook input is not valid UTF-8" }
    }
  })().catch((error: unknown): HookInput => ({
    ok: false,
    reason: `the hook input could not be read (${error instanceof Error ? error.message : String(error)})`,
  }))
  try {
    return await Promise.race([read, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// --- dispatcher ----------------------------------------------------------------

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  const [command, ...rest] = argv
  try {
    switch (command) {
      case "init":
        return runInit(rest, io)
      case "uninstall":
        return runUninstall(rest, io)
      case "doctor":
        return await runDoctor(rest, io)
      case "script":
        return await runScript(rest, io)
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.stderr(usage())
        return command === undefined ? 2 : 0
      default:
        io.stderr(`unknown command: ${command}\n${usage()}`)
        return 2
    }
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

function usage(): string {
  return `Usage:
  ${NAME} hook [--hook-timeout <seconds>]          (run by agy; JSON in, decision out)
  ${NAME} init [--project] [--directory <dir>] [--matcher <regex>] [--timeout <seconds>] [--command <cmd>] [--force] [--dry-run]
  ${NAME} uninstall [--project] [--directory <dir>] [--force] [--dry-run]
  ${NAME} doctor [--directory <dir>] [--json]
  ${NAME} script command --file <path> --host <host> [--port <port>] [--shell bash|sh]
`
}

// --- init / uninstall ------------------------------------------------------------

/** Hook timeout (seconds) that leaves the whole review budget plus margin. */
export function hookTimeoutFor(config: ReviewerConfig): number {
  return Math.ceil((reviewBudgetMs(config) + HOOK_SAFETY_MARGIN_MS) / 1000) + 2
}

function targetPath(project: boolean, directory: string, io: CliIO): string {
  return project ? projectHooksPath(directory) : globalHooksPath(io.home)
}

function runInit(argv: string[], io: CliIO): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: "boolean" },
      directory: { type: "string" },
      matcher: { type: "string" },
      timeout: { type: "string" },
      command: { type: "string" },
      force: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  })
  const directory = resolve(io.cwd, values.directory ?? ".")
  if (values.project && !existsSync(directory)) {
    io.stderr(`init: project directory does not exist: ${directory}\n`)
    return 1
  }
  const config = loadResolvedConfig(undefined, directory, "trusted", ANTIGRAVITY)
  let timeout = hookTimeoutFor(config)
  if (values.timeout !== undefined) {
    const parsed = Number(values.timeout)
    if (!/^\d+$/.test(values.timeout) || parsed < 1 || parsed > MAX_HOOK_TIMEOUT_SECONDS) {
      io.stderr(
        `init: --timeout must be a whole number of seconds (1-${MAX_HOOK_TIMEOUT_SECONDS})\n`,
      )
      return 2
    }
    timeout = parsed
  }
  const base = values.command ?? io.selfCommand
  if (!base.trim()) {
    io.stderr("init: --command must not be empty\n")
    return 2
  }
  const registration = {
    matcher: values.matcher ?? DEFAULT_MATCHER,
    command: `${base} hook --hook-timeout ${timeout}`,
    timeout,
  }
  const dryRun = Boolean(values["dry-run"])
  const plan = planInstall(targetPath(Boolean(values.project), directory, io), registration, {
    force: Boolean(values.force),
  })
  if (plan.action === "refuse") {
    if (dryRun && plan.discarded !== undefined)
      printDryRun(io, {
        command: "init",
        path: plan.path,
        action: plan.action,
        reason: plan.reason,
        wouldDiscard: plan.discarded,
        requiresForce: true,
      })
    io.stderr(`init: ${plan.reason}\n`)
    return 1
  }
  for (const warning of [...configWarnings(config, io), ...matcherWarnings(registration.matcher)])
    io.stderr(`init: warning: ${warning}\n`)
  if (timeout * 1000 < reviewBudgetMs(config) + HOOK_SAFETY_MARGIN_MS)
    io.stderr(
      `init: warning: a ${timeout}s hook timeout cuts the ${reviewBudgetMs(config)}ms review budget short\n`,
    )
  if ("discarded" in plan && plan.discarded !== undefined)
    io.stderr(
      `init: warning: --force ${dryRun ? "would discard" : "discards"} ${plan.discarded.join(", ")} from the "${HOOK_REGISTRATION_KEY}" entry\n`,
    )
  return report("init", [plan], dryRun, io, registration)
}

function runUninstall(argv: string[], io: CliIO): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: "boolean" },
      directory: { type: "string" },
      force: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  })
  const directory = resolve(io.cwd, values.directory ?? ".")
  // agy reads project hooks from every folder variant: remove the
  // registration from whichever of them holds it.
  const paths = values.project ? projectHooksPaths(directory) : [globalHooksPath(io.home)]
  const plans = paths.map((path) => planUninstall(path, { force: Boolean(values.force) }))
  let code = 0
  const usable: Array<Exclude<HooksPlan, { action: "refuse" }>> = []
  for (const plan of plans) {
    if (plan.action === "refuse") {
      io.stderr(`uninstall: ${plan.reason}\n`)
      code = 1
    } else usable.push(plan)
  }
  const acted = usable.filter((plan) => plan.action !== "absent")
  const shown = acted.length > 0 ? acted : usable.slice(0, 1)
  const result = report("uninstall", shown, Boolean(values["dry-run"]), io)
  if (values.project && acted.length === 0 && usable.length > 0)
    io.stdout(
      `uninstall: also checked ${PROJECT_HOOK_DIRS.slice(1)
        .map((folder) => join(directory, folder, "hooks.json"))
        .join(", ")}\n`,
    )
  return Math.max(code, result)
}

function printDryRun(io: CliIO, plan: Record<string, unknown>): void {
  io.stdout(`${JSON.stringify({ dryRun: true, ...plan }, null, 2)}\n`)
}

/** Apply and print the outcome. The rest of hooks.json is never printed
 *  (other hooks' commands may carry credentials): only the reviewer's own
 *  entry and the names of the entries left as they were. */
function report(
  verb: "init" | "uninstall",
  plans: Array<Exclude<HooksPlan, { action: "refuse" }>>,
  dryRun: boolean,
  io: CliIO,
  registration?: { matcher: string; command: string; timeout: number },
): number {
  const preservedOf = (plan: HooksPlan) =>
    "content" in plan
      ? Object.keys(JSON.parse(plan.content) as Record<string, unknown>).filter(
          (key) => key !== HOOK_REGISTRATION_KEY,
        )
      : []
  if (dryRun) {
    const [first] = plans
    if (first === undefined) return 0
    printDryRun(io, {
      command: verb,
      path: first.path,
      action: first.action,
      ...(registration && first.action !== "absent"
        ? { entry: { [HOOK_REGISTRATION_KEY]: registrationEntry(registration) } }
        : {}),
      ...("discarded" in first && first.discarded !== undefined
        ? { wouldDiscard: first.discarded }
        : {}),
      preservedEntries: preservedOf(first),
      ...(plans.length > 1
        ? {
            locations: plans.map((plan) => ({
              path: plan.path,
              action: plan.action,
              preservedEntries: preservedOf(plan),
            })),
          }
        : {}),
    })
    return 0
  }
  let code = 0
  for (const plan of plans) {
    try {
      applyPlan(plan)
    } catch (error) {
      if (!(error instanceof HooksChangedError)) throw error
      io.stderr(`${verb}: ${error.message}\n`)
      code = 1
      continue
    }
    const messages: Record<HooksPlan["action"], string> = {
      add: `registered the reviewer hook in ${plan.path}`,
      update: `updated the reviewer hook in ${plan.path}`,
      unchanged: `the reviewer hook in ${plan.path} is already up to date`,
      remove: `removed the reviewer hook from ${plan.path}`,
      absent: `the reviewer hook is not registered in ${plan.path}`,
      refuse: "",
    }
    io.stdout(`${verb}: ${messages[plan.action]}\n`)
    const preserved = preservedOf(plan)
    if (preserved.length > 0)
      io.stdout(`${verb}: other hooks left untouched: ${preserved.join(", ")}\n`)
  }
  return code
}

function configWarnings(config: ReviewerConfig, io: CliIO): string[] {
  const warnings: string[] = []
  if (!isSystemOneReviewerModel(config.model)) {
    if (locateOpenCode(io.env, workspaceRoots([io.cwd], io.home)) === undefined)
      warnings.push(
        `model "${config.model}" is reviewed through the OpenCode CLI, but no \`opencode\` executable is on PATH; every reviewed call will take the failure-safe route until OpenCode 2 is installed (and its background service running) or "harnesses": { "antigravity": { "model": … } } in ${sharedConfigPath()} names a System One model`,
      )
  } else if (!io.env[systemOneApiKeyName(config.model)]?.trim())
    warnings.push(
      `${systemOneApiKeyName(config.model)} is not set; agy must run with it in its environment`,
    )
  if ((config.configDegraded?.length ?? 0) > 0)
    warnings.push(`the configuration is degraded: ${config.configDegraded!.join("; ")}`)
  return warnings
}

// --- doctor ------------------------------------------------------------------------

interface Check {
  status: "ok" | "warn" | "fail"
  name: string
  detail: string
}

async function runDoctor(argv: string[], io: CliIO): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { directory: { type: "string" }, json: { type: "boolean" } },
    strict: true,
    allowPositionals: false,
  })
  const directory = resolve(io.cwd, values.directory ?? ".")
  const checks: Check[] = []
  const config = loadResolvedConfig(undefined, directory, "trusted", ANTIGRAVITY)
  const budget = reviewBudgetMs(config)

  // agy reads the global file and, from the working directory up to the
  // repository root, every project folder variant: inspect all of them.
  const registrations: HookLocation[] = []
  for (const location of hookLocations(directory, io)) {
    const { scope, path } = location
    const file = readHooksFile(path)
    if (file.status === "missing") {
      if (scope === "global")
        checks.push({ status: "ok", name: `${scope} hooks`, detail: `${path} does not exist` })
      continue
    }
    if (file.status === "invalid") {
      checks.push({ status: "fail", name: `${scope} hooks`, detail: `${path} ${file.reason}` })
      continue
    }
    const found = findRegistration(file.data)
    if (!found.registered) {
      if (scope === "global")
        checks.push({ status: "ok", name: `${scope} hooks`, detail: `not registered in ${path}` })
      continue
    }
    registrations.push(location)
    checks.push(...registrationChecks(scope, path, found, budget, io))
  }
  if (!registrations.some((location) => location.scope === "project"))
    checks.push({
      status: "ok",
      name: "project hooks",
      detail: `not registered in ${projectHooksPath(directory)} nor in the other folders agy reads (${PROJECT_HOOK_DIRS.join(", ")}) up to ${searchRoot(directory)}`,
    })
  if (registrations.length > 1)
    checks.push({
      status: "warn",
      name: "duplicate registration",
      detail: `the reviewer hook is registered ${registrations.length} times (${registrations.map((location) => location.path).join(", ")}); agy runs every registration, so each tool call is reviewed more than once. Keep one and uninstall the others`,
    })
  for (const location of registrations.filter((entry) => !entry.managed))
    checks.push({
      status: "warn",
      name: "unmanaged registration",
      detail: `${location.path} is not where init writes (${projectHooksPath(directory)} or ${globalHooksPath(io.home)}); remove it with \`${NAME} uninstall --project --directory ${dirname(dirname(location.path))}\` if it is stale`,
    })
  const registered = registrations.length > 0
  if (!registered)
    checks.push({
      status: "fail",
      name: "registration",
      detail: `the reviewer hook is not registered; run \`${NAME} init\``,
    })

  checks.push({
    status: "ok",
    name: "config",
    detail: `model ${config.model}, escalationMode ${config.escalationMode}, enforcementMode ${config.enforcementMode}, review budget ${budget}ms (shared ${sharedConfigPath()}, global ${globalConfigPath(ANTIGRAVITY)})`,
  })
  if ((config.configDegraded?.length ?? 0) > 0)
    checks.push({
      status: "fail",
      name: "config layers",
      detail: `degraded, automatic approval is off: ${config.configDegraded!.join("; ")}`,
    })
  if (!isSystemOneReviewerModel(config.model)) {
    checks.push({
      status: "ok",
      name: "reviewer backend",
      detail: `${config.model} runs through the OpenCode CLI (isolated, tool-free reviewer session)`,
    })
    checks.push(
      ...(await checkOpenCodeBackend(config, {
        env: io.env,
        home: io.home,
        exec: io.openCodeExec,
        untrustedRoots: [directory],
      })),
    )
  } else {
    checks.push({ status: "ok", name: "model", detail: `${config.model} is supported` })
    const keyName = systemOneApiKeyName(config.model)
    checks.push(
      io.env[keyName]?.trim()
        ? { status: "ok", name: "api key", detail: `${keyName} is set` }
        : {
            status: "fail",
            name: "api key",
            detail: `${keyName} is not set in this environment (agy passes its own environment to hooks)`,
          },
    )
  }
  if (config.escalationReviewer !== undefined)
    checks.push({
      status: "warn",
      name: "escalation reviewer",
      detail: "escalationReviewer is ignored for agy: escalations go to the human",
    })

  const version = await io.agyVersion()
  checks.push(
    version === undefined
      ? { status: "warn", name: "agy", detail: "agy was not found or did not report a version" }
      : { status: "ok", name: "agy", detail: version },
  )

  if (values.json) io.stdout(`${JSON.stringify({ command: "doctor", checks }, null, 2)}\n`)
  else
    for (const check of checks)
      io.stdout(`${check.status.toUpperCase().padEnd(4)} ${check.name}: ${check.detail}\n`)
  return checks.some((check) => check.status === "fail") ? 1 : 0
}

interface HookLocation {
  scope: "global" | "project"
  path: string
  /** A location `init` writes (and `doctor` points the user to). */
  managed: boolean
}

/** The repository root above `directory` (a folder holding `.git`), or `/`. */
function searchRoot(directory: string): string {
  for (let dir = directory; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return dir
  }
}

/** Every hooks.json agy may read for a session in `directory`. */
function hookLocations(directory: string, io: CliIO): HookLocation[] {
  const locations: HookLocation[] = [
    { scope: "global", path: globalHooksPath(io.home), managed: true },
  ]
  const root = searchRoot(directory)
  for (let dir = directory; ; dir = dirname(dir)) {
    for (const path of projectHooksPaths(dir))
      locations.push({
        scope: "project",
        path,
        managed: dir === directory && path === projectHooksPath(directory),
      })
    if (dir === root || dirname(dir) === dir) break
  }
  return locations
}

/** Whether a registration actually protects: shape, enabled, command,
 *  timeout and matcher. */
function registrationChecks(
  scope: HookLocation["scope"],
  path: string,
  found: Extract<FoundRegistration, { registered: true }>,
  budget: number,
  io: CliIO,
): Check[] {
  if (found.registration === undefined)
    return [
      {
        status: "fail",
        name: `${scope} hooks`,
        detail: `the "${HOOK_REGISTRATION_KEY}" entry in ${path} has an unexpected shape; run init again`,
      },
    ]
  const { matcher, timeout, command } = found.registration
  const checks: Check[] = [
    {
      status: "ok",
      name: `${scope} hooks`,
      detail: `registered in ${path} (matcher ${matcher}, timeout ${timeout}s)`,
    },
  ]
  if (found.disabled)
    checks.push({
      status: "warn",
      name: `${scope} hook enabled`,
      detail: `the entry in ${path} sets "enabled": false; agy skips it and nothing is reviewed`,
    })
  checks.push(...commandChecks(scope, command, timeout, io))
  if (timeout * 1000 < budget + HOOK_SAFETY_MARGIN_MS)
    checks.push({
      status: "warn",
      name: `${scope} hook timeout`,
      detail: `${timeout}s is shorter than the ${budget}ms review budget plus margin; reviews will be cut to ${Math.max(0, timeout * 1000 - HOOK_SAFETY_MARGIN_MS)}ms (run init again to refresh it)`,
    })
  checks.push(...matcherChecks(scope, matcher))
  return checks
}

function commandChecks(
  scope: HookLocation["scope"],
  command: string,
  timeout: number,
  io: CliIO,
): Check[] {
  const name = `${scope} hook command`
  const checks: Check[] = []
  if (!/(^|\s)hook(\s|$)/.test(command))
    checks.push({
      status: "fail",
      name,
      detail: "the registered command does not run the hook subcommand",
    })
  const embedded = /(?:^|\s)--hook-timeout(?:=|\s+)(\d+)(?:\s|$)/.exec(command)
  const hookTimeout = embedded ? Number(embedded[1]) : DEFAULT_HOOK_TIMEOUT_SECONDS
  if (hookTimeout > timeout)
    checks.push({
      status: "fail",
      name: `${scope} hook timeout`,
      detail: `the command's --hook-timeout (${hookTimeout}s${embedded ? "" : ", the default"}) is longer than the registration's timeout (${timeout}s): agy kills the hook before its own deadline; run init again`,
    })
  else if (hookTimeout < timeout)
    checks.push({
      status: "warn",
      name: `${scope} hook timeout`,
      detail: `the command's --hook-timeout (${hookTimeout}s${embedded ? "" : ", the default"}) differs from the registration's timeout (${timeout}s); reviews stop early. Run init again`,
    })
  const form = parseInitCommand(command)
  if (form === undefined) {
    checks.push({
      status: "warn",
      name,
      detail: "custom command, not verified (it does not have the form init writes)",
    })
    return checks
  }
  const executable = findExecutable(form.executable, io.env.PATH)
  if (executable === undefined)
    checks.push({
      status: "fail",
      name,
      detail: `${form.executable} does not exist or is not executable${isAbsolute(form.executable) ? "" : " on this PATH"}`,
    })
  if (form.script !== undefined && !isFile(form.script))
    checks.push({ status: "fail", name, detail: `${form.script} does not exist` })
  if (executable !== undefined && (form.script === undefined || isFile(form.script)))
    checks.push({
      status: "ok",
      name,
      detail: `runs ${[executable, form.script].filter(Boolean).join(" ")}`,
    })
  return checks
}

function matcherChecks(scope: HookLocation["scope"], matcher: string): Check[] {
  const name = `${scope} hook matcher`
  const invalid = validateMatcher(matcher)
  if (invalid !== undefined) return [{ status: "fail", name, detail: invalid }]
  const uncovered = uncoveredRiskTools(matcher)
  const essential = uncovered.filter((tool) => tool.essential)
  const checks: Check[] = []
  if (essential.length > 0)
    checks.push({
      status: "fail",
      name,
      detail: `${matcher} does not match ${essential.map((tool) => tool.name).join(", ")}: shell commands or file writes are never reviewed. Run init again (the default matches every tool)`,
    })
  else if (uncovered.length > 0)
    checks.push({
      status: "warn",
      name,
      detail: `${matcher} leaves ${uncovered.map((tool) => tool.name).join(", ")} unreviewed`,
    })
  else
    checks.push({
      status: "ok",
      name,
      detail: `${matcher} covers the ${KNOWN_RISK_TOOLS.length} known risk tools`,
    })
  for (const warning of matcherWarnings(matcher).filter((text) => text.includes("RE2")))
    checks.push({ status: "warn", name, detail: warning })
  return checks
}

/** The executable and script of a command in the form init writes
 *  (`<exe> [<script>] hook --hook-timeout <n>`, each part single-quoted or a
 *  plain word); undefined for any other command. */
export function parseInitCommand(
  command: string,
): { executable: string; script?: string } | undefined {
  const TOKEN = /'((?:[^']|'\\'')*)'|([A-Za-z0-9_@%+=:,./-]+)/y
  const tokens: string[] = []
  let i = 0
  while (i < command.length) {
    if (command[i] === " ") {
      i++
      continue
    }
    TOKEN.lastIndex = i
    const match = TOKEN.exec(command)
    if (!match) return undefined
    i = TOKEN.lastIndex
    if (i < command.length && command[i] !== " ") return undefined
    tokens.push(match[1] !== undefined ? match[1].replace(/'\\''/g, "'") : match[2]!)
  }
  const tail = tokens.slice(-3)
  if (tail[0] !== "hook" || tail[1] !== "--hook-timeout" || !/^\d+$/.test(tail[2] ?? ""))
    return undefined
  const [executable, script, ...extra] = tokens.slice(0, -3)
  if (executable === undefined || extra.length > 0) return undefined
  if (executable.includes("/") && !isAbsolute(executable)) return undefined
  if (script === undefined) return { executable }
  return isAbsolute(script) ? { executable, script } : undefined
}

function findExecutable(name: string, path: string | undefined): string | undefined {
  const candidates = name.includes("/")
    ? isAbsolute(name)
      ? [name]
      : []
    : (path ?? "")
        .split(delimiter)
        .filter((dir) => isAbsolute(dir))
        .map((dir) => join(dir, name))
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      continue
    }
  }
  return undefined
}

function isFile(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

// --- script ------------------------------------------------------------------------

/** Same contract as the OpenCode CLI's `script command`: the engine points
 *  agents here when an SSH script could not be inspected. */
async function runScript(argv: string[], io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      file: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      shell: { type: "string" },
    },
    strict: true,
    allowPositionals: true,
  })
  const file = values.file
  const host = values.host
  const shell = values.shell ?? "bash"
  const port = values.port === undefined ? undefined : Number(values.port)
  if (
    positionals.length !== 1 ||
    positionals[0] !== "command" ||
    !file ||
    !/^[A-Za-z0-9_./-]+$/.test(file) ||
    !host ||
    !/^[A-Za-z0-9_.@-]+$/.test(host) ||
    host.startsWith("-") ||
    (shell !== "bash" && shell !== "sh") ||
    (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
  ) {
    io.stderr(
      "Usage: script command --file <simple-path> --host <host> [--port <port>] [--shell bash|sh]\n",
    )
    return 2
  }
  const evidence = await includeEvidenceFile(file, io.cwd, io.cwd, io.cwd, VERIFIED_SCRIPT_LIMIT)
  if (
    evidence.status !== "included" ||
    evidence.includedSha256 === undefined ||
    evidence.content === undefined ||
    redactSecrets(evidence.content) !== evidence.content
  ) {
    io.stderr(
      `Script cannot be fully inspected (${evidence.status}). Use a text file of at most 64 KiB inside the workspace, without secrets.\n`,
    )
    return 1
  }
  io.stdout(
    `${renderVerifiedSshScriptCommand({
      path: file,
      destination: host,
      ...(port === undefined ? {} : { port }),
      sha256: evidence.includedSha256,
      shell,
    })}\n`,
  )
  return 0
}

// --- process wiring ------------------------------------------------------------------

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function processIO(): CliIO {
  return {
    home: homedir(),
    env: process.env,
    cwd: process.cwd(),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    selfCommand: `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))}`,
    agyVersion: probeAgyVersion,
    openCodeExec: spawnOpenCode,
  }
}

/** `<command> --version`, first line. Resolves within `timeoutMs` whatever
 *  happens: a child that hangs is killed, and a descendant that keeps the
 *  pipe open (a daemon agy starts) is not waited for once the child exits. */
export function probeAgyVersion(command = "agy", timeoutMs = 5_000): Promise<string | undefined> {
  return new Promise((done) => {
    let output = ""
    let settled = false
    let child: ChildProcess | undefined
    const firstLine = () => output.trim().split("\n")[0]?.trim() || undefined
    const finish = (value: string | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (child !== undefined) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
        child.stdout?.destroy()
        child.unref()
      }
      done(value)
    }
    const timer = setTimeout(() => finish(undefined), timeoutMs)
    try {
      child = spawn(command, ["--version"], { stdio: ["ignore", "pipe", "ignore"] })
    } catch {
      finish(undefined)
      return
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.length < 1_000) output += chunk.toString("utf8")
    })
    child.on("error", () => finish(undefined))
    child.on("exit", (code) => {
      // Give the pipe a moment to drain, then stop waiting for "close".
      if (code !== 0) finish(undefined)
      else setTimeout(() => finish(firstLine()), 100)
    })
    child.on("close", (code) => finish(code === 0 ? firstLine() : undefined))
  })
}
