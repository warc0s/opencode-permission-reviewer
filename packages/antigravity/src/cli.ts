#!/usr/bin/env bun
/**
 * `antigravity-permission-reviewer`: the permission reviewer for Antigravity
 * CLI (agy).
 *
 *   hook       the PreToolUse entry agy runs (JSON on stdin, decision on stdout)
 *   init       register the hook in agy's hooks.json (idempotent)
 *   uninstall  remove only the reviewer's registration
 *   doctor     check registration, config, model, API key and agy
 *   script     print a hash-checked SSH command for a local script
 */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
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
  DEFAULT_HOOK_TIMEOUT_SECONDS,
  HOOK_SAFETY_MARGIN_MS,
  runHook,
  WATCHDOG_LEAD_MS,
  type HookInput,
} from "./hook.ts"
import { MAX_HOOK_INPUT_BYTES } from "./hook-payload.ts"
import {
  applyPlan,
  DEFAULT_MATCHER,
  findRegistration,
  planInstall,
  planUninstall,
  readHooksFile,
  registrationEntry,
  type HooksPlan,
} from "./hooks-config.ts"
import { globalHooksPath, HOOK_REGISTRATION_KEY, projectHooksPath } from "./paths.ts"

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
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  if (argv[0] === "hook") await hookMain(argv.slice(1))
  else process.exit(await runCli(argv, processIO()))
}

// --- hook --------------------------------------------------------------------

/** Process wrapper around runHook. Writes exactly one decision to stdout and
 *  exits 0; a watchdog answers (deny) if the review overruns agy's timeout,
 *  so agy never has to kill the process. Diagnostics go to stderr only. */
async function hookMain(argv: string[]): Promise<void> {
  const startedAt = Math.min(Date.now(), Math.round(performance.timeOrigin))
  let emitted = false
  const emit = (decision: HookDecision) => {
    if (emitted) return
    emitted = true
    process.stdout.write(serializeDecision(decision), (error) => process.exit(error ? 1 : 0))
  }
  const parsedArgs = parseHookArgs(argv)
  const timeoutSeconds = parsedArgs.ok ? parsedArgs.timeoutSeconds : DEFAULT_HOOK_TIMEOUT_SECONDS
  const watchdog = setTimeout(
    () =>
      emit(emergencyDecision("the review did not finish before the hook timeout; call blocked.")),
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
    const outcome = await runHook({
      input,
      home: homedir(),
      env: process.env,
      hookTimeoutSeconds: timeoutSeconds,
      startedAt,
    })
    clearTimeout(watchdog)
    emit(outcome.decision)
  } catch (error) {
    clearTimeout(watchdog)
    console.error(`[${NAME}] hook failed`, error instanceof Error ? error.message : String(error))
    emit(emergencyDecision("internal error while reviewing the tool call; call blocked."))
  }
}

function startedAtDelay(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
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
    if (!/^\d+$/.test(raw) || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600)
      return { ok: false, reason: "--hook-timeout must be a whole number of seconds (1-3600)" }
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
  ${NAME} init [--project] [--directory <dir>] [--matcher <regex>] [--timeout <seconds>] [--command <cmd>] [--dry-run]
  ${NAME} uninstall [--project] [--directory <dir>] [--dry-run]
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
    if (!/^\d+$/.test(values.timeout) || parsed < 1 || parsed > 3600) {
      io.stderr("init: --timeout must be a whole number of seconds (1-3600)\n")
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
  const plan = planInstall(targetPath(Boolean(values.project), directory, io), registration)
  if (plan.action === "refuse") {
    io.stderr(`init: ${plan.reason}\n`)
    return 1
  }
  for (const warning of configWarnings(config, io)) io.stderr(`init: warning: ${warning}\n`)
  if (timeout * 1000 < reviewBudgetMs(config) + HOOK_SAFETY_MARGIN_MS)
    io.stderr(
      `init: warning: a ${timeout}s hook timeout cuts the ${reviewBudgetMs(config)}ms review budget short\n`,
    )
  return report("init", plan, Boolean(values["dry-run"]), io, registration)
}

function runUninstall(argv: string[], io: CliIO): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: "boolean" },
      directory: { type: "string" },
      "dry-run": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  })
  const directory = resolve(io.cwd, values.directory ?? ".")
  const plan = planUninstall(targetPath(Boolean(values.project), directory, io))
  if (plan.action === "refuse") {
    io.stderr(`uninstall: ${plan.reason}\n`)
    return 1
  }
  return report("uninstall", plan, Boolean(values["dry-run"]), io)
}

/** Print the outcome. The rest of hooks.json is never printed (other hooks'
 *  commands may carry credentials): only the reviewer's own entry and the
 *  names of the entries left as they were. */
function report(
  verb: "init" | "uninstall",
  plan: Exclude<HooksPlan, { action: "refuse" }>,
  dryRun: boolean,
  io: CliIO,
  registration?: { matcher: string; command: string; timeout: number },
): number {
  const preserved =
    "content" in plan
      ? Object.keys(JSON.parse(plan.content) as Record<string, unknown>).filter(
          (key) => key !== HOOK_REGISTRATION_KEY,
        )
      : []
  if (dryRun) {
    io.stdout(
      `${JSON.stringify(
        {
          command: verb,
          dryRun: true,
          path: plan.path,
          action: plan.action,
          ...(registration && plan.action !== "absent"
            ? { entry: { [HOOK_REGISTRATION_KEY]: registrationEntry(registration) } }
            : {}),
          preservedEntries: preserved,
        },
        null,
        2,
      )}\n`,
    )
    return 0
  }
  applyPlan(plan)
  const messages: Record<HooksPlan["action"], string> = {
    add: `registered the reviewer hook in ${plan.path}`,
    update: `updated the reviewer hook in ${plan.path}`,
    unchanged: `the reviewer hook in ${plan.path} is already up to date`,
    remove: `removed the reviewer hook from ${plan.path}`,
    absent: `the reviewer hook is not registered in ${plan.path}`,
    refuse: "",
  }
  io.stdout(`${verb}: ${messages[plan.action]}\n`)
  if (preserved.length > 0)
    io.stdout(`${verb}: other hooks left untouched: ${preserved.join(", ")}\n`)
  return 0
}

function configWarnings(config: ReviewerConfig, io: CliIO): string[] {
  const warnings: string[] = []
  if (!isSystemOneReviewerModel(config.model))
    warnings.push(
      `model "${config.model}" cannot review agy calls (System One models only); every reviewed call will go to the human until "harnesses": { "antigravity": { "model": … } } is set in ${sharedConfigPath()}`,
    )
  else if (!io.env[systemOneApiKeyName(config.model)]?.trim())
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

  let registered = false
  for (const [scope, path] of [
    ["global", globalHooksPath(io.home)],
    ["project", projectHooksPath(directory)],
  ] as const) {
    const file = readHooksFile(path)
    if (file.status === "missing") {
      checks.push({ status: "ok", name: `${scope} hooks`, detail: `${path} does not exist` })
      continue
    }
    if (file.status === "invalid") {
      checks.push({ status: "fail", name: `${scope} hooks`, detail: `${path} ${file.reason}` })
      continue
    }
    const found = findRegistration(file.data)
    if (!found.registered) {
      checks.push({ status: "ok", name: `${scope} hooks`, detail: `not registered in ${path}` })
      continue
    }
    registered = true
    if (found.registration === undefined) {
      checks.push({
        status: "fail",
        name: `${scope} hooks`,
        detail: `the "${HOOK_REGISTRATION_KEY}" entry in ${path} has an unexpected shape; run init again`,
      })
      continue
    }
    const { matcher, timeout, command } = found.registration
    checks.push({
      status: "ok",
      name: `${scope} hooks`,
      detail: `registered in ${path} (matcher ${matcher}, timeout ${timeout}s)`,
    })
    if (!/\bhook\b/.test(command))
      checks.push({
        status: "fail",
        name: `${scope} hook command`,
        detail: "the registered command does not run the hook subcommand",
      })
    if (timeout * 1000 < budget + HOOK_SAFETY_MARGIN_MS)
      checks.push({
        status: "warn",
        name: `${scope} hook timeout`,
        detail: `${timeout}s is shorter than the ${budget}ms review budget plus margin; reviews will be cut to ${Math.max(0, timeout * 1000 - HOOK_SAFETY_MARGIN_MS)}ms (run init again to refresh it)`,
      })
  }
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
      status: "fail",
      name: "model",
      detail: `"${config.model}" is not a System One model; agy hooks can only use System One reviewers. Set "harnesses": { "antigravity": { "model": "…" } } in ${sharedConfigPath()}`,
    })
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
  }
}

function probeAgyVersion(): Promise<string | undefined> {
  return new Promise((done) => {
    let output = ""
    let child
    try {
      child = spawn("agy", ["--version"], { stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 })
    } catch {
      done(undefined)
      return
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.length < 1_000) output += chunk.toString("utf8")
    })
    child.on("error", () => done(undefined))
    child.on("close", (code) =>
      done(code === 0 && output.trim() ? output.trim().split("\n")[0] : undefined),
    )
  })
}
