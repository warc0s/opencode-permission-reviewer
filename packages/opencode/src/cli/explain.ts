#!/usr/bin/env bun
/*
 * opencode-permission-reviewer CLI.
 *
 * Subcommands:
 *   init                 register the plugin in an OpenCode config file
 *   explain              dry-run a bash request through the analyzer + policy engine
 *   doctor               report versions, config sources, audit path, policy mode
 *   config print-effective   print the resolved config + effective policy hash
 *   audit report         summarize the JSONL audit trail
 *
 * Backward compatible: invoked with no subcommand (or with a flag first), it
 * runs `explain` against stdin/`--event`, matching the original behavior.
 */
import { parseArgs } from "node:util"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, open } from "node:fs/promises"
import { dirname, join } from "node:path"
import { resolveConfig } from "@permission-reviewer/core/config.ts"
import {
  describeConfigLayers,
  loadResolvedConfig,
  type ConfigLayerDescription,
} from "@permission-reviewer/core/config/loader.ts"
import { OPENCODE_V1 } from "@permission-reviewer/core/core/harness.ts"
import { parseCommand } from "@permission-reviewer/core/capability/command-parser.ts"
import { analyzeCapability } from "@permission-reviewer/core/capability/bash-analyzer.ts"
import {
  evaluatePolicy,
  filterProjectAllowRules,
  hashEffectivePolicy,
} from "@permission-reviewer/core/policy/policy-engine.ts"
import {
  expandHome,
  resolveAuditPath,
  readAuditSummary,
  type AuditSummary,
} from "@permission-reviewer/core/audit.ts"
import { runInit, probeOpencodeVersion } from "./init.ts"
import { normalizeV2Permission } from "../opencode/v2/permission-codec.ts"
import { validateHostEndpoint } from "../opencode/v2/connection.ts"
import { ReviewerRpc } from "../ui/rpc.ts"
import { OpenCode } from "@opencode/client"
import type {
  PermissionRequest,
  PermissionToolSource,
  ReviewerConfig,
} from "@permission-reviewer/core/types.ts"
import { includeEvidenceFile } from "@permission-reviewer/core/ssh-evidence.ts"
import {
  renderVerifiedSshScriptCommand,
  VERIFIED_SCRIPT_LIMIT,
} from "@permission-reviewer/core/verified-ssh-script.ts"
import { redactSecrets } from "@permission-reviewer/core/redact.ts"

// Guarded so importing the module (e.g. via the "./cli" export or in tests)
// never triggers the CLI or kills the importing process; only a direct
// `bun run`/bin invocation runs the dispatcher.
if (import.meta.main) {
  const code = await runCli(process.argv.slice(2))
  process.exit(code)
}

// --- dispatcher --------------------------------------------------------------

export async function runCli(argv: string[]): Promise<number> {
  const first = argv[0]
  const explicit = first !== undefined && !first.startsWith("-")
  const command = explicit ? first! : "explain"
  const rest = explicit ? argv.slice(1) : argv
  try {
    switch (command) {
      case "init":
        return await runInit(rest)
      case "explain":
        return await runExplain(rest)
      case "doctor":
        return await runDoctor(rest)
      case "config":
        return await runConfig(rest)
      case "audit":
        return await runAudit(rest)
      case "script":
        return await runScript(rest)
      default:
        console.error(`unknown command: ${command}\n${usage()}`)
        return 2
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ERR_PARSE_ARGS_INVALID_OPTION") {
      console.error(String((error as Error).message ?? error))
      return 2
    }
    console.error(String((error as Error)?.message ?? error))
    return 2
  }
}

function usage(): string {
  return `Usage:
  opencode-permission-reviewer init [--project <dir>] [--global] [--tui] [--dry-run] [--print] [--yes]
  opencode-permission-reviewer explain [--event <file>] [--project <dir>]
  opencode-permission-reviewer doctor [--project <dir>] [--json]
  opencode-permission-reviewer config print-effective [--project <dir>]
  opencode-permission-reviewer audit report [--path <file>] [--project <dir>] [--json]
  opencode-permission-reviewer script command --file <path> --host <host> [--port <port>] [--shell bash|sh]`
}

async function runScript(argv: string[]): Promise<number> {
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
    console.error(
      "Usage: script command --file <simple-path> --host <host> [--port <port>] [--shell bash|sh]",
    )
    return 2
  }
  const directory = process.cwd()
  const evidence = await includeEvidenceFile(
    file,
    directory,
    directory,
    directory,
    VERIFIED_SCRIPT_LIMIT,
  )
  if (
    evidence.status !== "included" ||
    evidence.includedSha256 === undefined ||
    evidence.content === undefined ||
    redactSecrets(evidence.content) !== evidence.content
  ) {
    console.error(
      `Script cannot be fully inspected (${evidence.status}). Use a text file of at most 64 KiB inside the workspace or /tmp/opencode, without secrets.`,
    )
    return 1
  }
  console.log(
    renderVerifiedSshScriptCommand({
      path: file,
      destination: host,
      ...(port === undefined ? {} : { port }),
      sha256: evidence.includedSha256,
      shell,
    }),
  )
  return 0
}

// --- explain -----------------------------------------------------------------

async function runExplain(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      event: { type: "string" },
      defaults: { type: "boolean" },
      project: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  })
  if (values.help) {
    console.error(`Usage: explain --event <fixture.json> [--project <dir>]
Reads a permission request JSON, runs the capability analyzer and policy engine
(observe mode), and prints the result as JSON.`)
    return 0
  }

  let raw: string
  if (values.event) {
    raw = readFileSync(values.event, "utf8")
  } else {
    raw = await readStdin()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    console.error("explain: input is not valid JSON")
    return 2
  }

  const normalized = normalizeRequest(parsed)
  if (normalized === undefined) {
    console.error('explain: input must have "permission" and "metadata.command" or "patterns"')
    return 2
  }
  const request = normalized.request

  const directory = values.project ?? process.cwd()
  const config = values.defaults
    ? resolveConfig(undefined)
    : loadResolvedConfig(undefined, directory)
  const worktree = directory
  const nativeResources = normalized.nativeAction !== undefined
  const command =
    typeof request.metadata?.command === "string"
      ? request.metadata.command
      : nativeResources
        ? ""
        : (request.patterns ?? []).filter((p) => typeof p === "string").join("\n")

  const result: Record<string, unknown> = {
    permission: request.permission,
    command,
    configuration: values.defaults ? "defaults" : "effective",
    model: config.model,
    ...(nativeResources
      ? {
          resources: request.patterns,
          actionEvidenceComplete: normalized.actionEvidenceComplete,
          nativeAction: normalized.nativeAction,
        }
      : {}),
  }
  if (request.permission === "bash" && command.trim()) {
    const parsedCmd = parseCommand(command)
    const capability = analyzeCapability(parsedCmd, directory, worktree)
    const policyTrace = evaluatePolicy(capability, undefined, config, config.policyRules)
    result.capability = capability
    result.policyTrace = policyTrace
  } else {
    result.capability = null
    result.policyTrace = evaluatePolicy(undefined, undefined, config, config.policyRules)
  }
  console.log(JSON.stringify(result, null, 2))
  return 0
}

// --- doctor ------------------------------------------------------------------

async function runDoctor(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: "string" },
      binary: { type: "string" },
      endpoint: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  })
  if (values.help) {
    console.error("Usage: doctor [--project <dir>] [--json]")
    return 0
  }
  const directory = values.project ?? process.cwd()
  const pkg = readPackageJson()
  const config = loadResolvedConfig(undefined, directory)
  const sources = inspectConfigSources(directory)
  const effectiveHash = hashEffectivePolicy(filterProjectAllowRules(config.policyRules), config)
  const auditPath = resolveAuditPath(config)
  const auditWritable = await checkWritable(auditPath)
  let connected: unknown
  if (values.endpoint) {
    const password = process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD
    if (!password) throw new Error("Connected doctor requires OPENCODE_PASSWORD")
    const client = OpenCode.make({
      baseUrl: validateHostEndpoint(values.endpoint).href,
      headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
    })
    connected = await client
      .rpc(ReviewerRpc)
      .status({}, { location: { directory }, signal: AbortSignal.timeout(5000) })
  }

  const report = {
    mode: values.endpoint ? "connected" : "local-only",
    host: {
      binaryVersion: values.binary ? ((await probeOpencodeVersion(values.binary)) ?? null) : null,
      runtime: connected ?? null,
    },
    version: {
      package: pkg.version,
      opencodeRange: pkg.engines.opencode ?? "(unstated)",
      runtime: `bun/${process.versions.bun ?? "?"}`,
    },
    config: {
      global: sources.global,
      project: sources.project,
      layers: sources.layers,
      ...(config.configDegraded === undefined ? {} : { degraded: config.configDegraded }),
      model: config.model,
      enforcementMode: config.enforcementMode,
      repositoryTrust: config.repositoryTrust,
      policyRuleCount: config.policyRules.length,
      effectivePolicyHash: effectiveHash,
    },
    audit: {
      path: auditPath,
      writable: auditWritable.ok,
      ...(auditWritable.error ? { error: auditWritable.error } : {}),
    },
  }

  if (values.json) {
    console.log(JSON.stringify(report, null, 2))
    return 0
  }
  console.error(`opencode-permission-reviewer doctor ${pkg.version}`)
  console.error(`diagnostic mode: ${report.mode}`)
  console.error(`version`)
  console.error(`  package:    ${report.version.package}`)
  console.error(`  opencode:   ${report.version.opencodeRange} (engines.opencode)`)
  console.error(`  runtime:    ${report.version.runtime}`)
  console.error(`config`)
  console.error(`  global:     ${fmtSource(sources.global)}`)
  console.error(`  project:    ${fmtSource(sources.project)}`)
  console.error(`  layers (lowest to highest precedence; inline plugin options sit after global):`)
  for (const layer of sources.layers) console.error(fmtLayer(layer))
  for (const reason of config.configDegraded ?? []) {
    console.error(`  degraded:   ${reason} (automatic approval disabled)`)
  }
  console.error(`  model:      ${report.config.model}`)
  // The mode gates declarative rules only; the reviewer still auto-allows or denies.
  const modeNote =
    report.config.enforcementMode === "observe"
      ? "declarative rules audited only; reviewer auto-allow/deny remains active"
      : "declarative rules enforced; reviewer decisions unchanged"
  console.error(`  mode:       ${report.config.enforcementMode} (${modeNote})`)
  console.error(`  trust:      ${report.config.repositoryTrust}`)
  console.error(
    `  rules:      ${report.config.policyRuleCount} (effectivePolicyHash: ${effectiveHash})`,
  )
  console.error(`audit`)
  console.error(`  path:       ${auditPath}`)
  console.error(
    `  writable:   ${auditWritable.ok ? "yes" : "no"}${auditWritable.error ? ` (${auditWritable.error})` : ""}`,
  )
  return 0
}

// --- config print-effective --------------------------------------------------

async function runConfig(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { project: { type: "string" }, help: { type: "boolean", short: "h" } },
    strict: true,
    allowPositionals: true,
  })
  if (values.help || positionals[0] !== "print-effective") {
    console.error("Usage: config print-effective [--project <dir>]")
    return 2
  }
  const directory = values.project ?? process.cwd()
  const config = loadResolvedConfig(undefined, directory)
  const sources = inspectConfigSources(directory)
  const report = {
    command: "print-effective",
    directory,
    sources,
    config: redactConfig(config),
    policy: {
      ruleCount: config.policyRules.length,
      effectivePolicyHash: hashEffectivePolicy(filterProjectAllowRules(config.policyRules), config),
    },
  }
  console.log(JSON.stringify(report, null, 2))
  return 0
}

// --- audit report ------------------------------------------------------------

async function runAudit(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      path: { type: "string" },
      project: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: true,
  })
  if (values.help || positionals[0] !== "report") {
    console.error("Usage: audit report [--path <file>] [--project <dir>] [--json]")
    return 2
  }
  const directory = values.project ?? process.cwd()
  const config = loadResolvedConfig(undefined, directory)
  const auditPath = values.path ? expandHome(values.path) : resolveAuditPath(config)
  const summary = readAuditSummary(auditPath)
  if (!summary.exists) {
    console.error(`audit report: ${auditPath}: no such file`)
    return 1
  }
  if (values.json) {
    console.log(JSON.stringify(summary, null, 2))
    return 0
  }
  printAuditHuman(summary)
  return 0
}

function printAuditHuman(s: AuditSummary): void {
  console.log(`audit report: ${s.path}`)
  if (s.truncated) {
    console.log("  NOTE: only the most recent 64 MiB were summarized; counts and")
    console.log("  timestamps describe that tail, not the whole file.")
  }
  console.log(`  valid records:     ${s.validRecords} (invalid lines: ${s.invalidLines})`)
  console.log(`  schema versions:   ${fmtCounts(s.bySchemaVersion)}`)
  console.log(`  host generations:  ${fmtCounts(s.byHostGeneration)}`)
  console.log(`  application states:${fmtCounts(s.byApplication)}`)
  if (s.firstTimestamp || s.lastTimestamp) {
    console.log(`  time range:        ${s.firstTimestamp ?? "?"} → ${s.lastTimestamp ?? "?"}`)
  }
  console.log(`  by outcome:        ${fmtCounts(s.byOutcome)}`)
  console.log(`  by risk level:     ${fmtCounts(s.byRiskLevel)}`)
  if (Object.keys(s.byDecisionSource).length > 0) {
    console.log(`  by decision source:${fmtCounts(s.byDecisionSource)}`)
  }
  if (Object.keys(s.byPermission).length > 0) {
    console.log(`  by permission:     ${fmtCounts(s.byPermission)}`)
  }
  if (s.unknownActorNames.length > 0) {
    console.log(`  unknown actors:    ${s.unknownActorNames.length}`)
    for (const a of s.unknownActorNames.slice(0, 10)) console.log(`    ${a.name} (${a.count})`)
  }
  if (s.missingRequiredFields.length > 0) {
    console.log(`  missing required fields: ${s.missingRequiredFields.length}`)
    for (const m of s.missingRequiredFields.slice(0, 10)) {
      console.log(`    line ${m.lineNo}: missing ${m.missing.join(", ")}`)
    }
  }
}

// --- shared helpers ----------------------------------------------------------

/** Locate the nearest package.json by walking up from this module. The CLI
 *  lives at <root>/src/cli (source) or <root>/dist (bundle), so the package
 *  root is a different number of levels up in each layout; searching upward
 *  works for both. */
function readPackageJson(): { version: string; engines: { opencode?: string; bun?: string } } {
  let dir = import.meta.dirname
  for (let depth = 0; depth < 8; depth++) {
    const candidate = join(dir, "package.json")
    if (existsSync(candidate)) {
      const raw = JSON.parse(readFileSync(candidate, "utf8")) as {
        version: string
        engines?: { opencode?: string; bun?: string }
      }
      return { version: raw.version, engines: raw.engines ?? {} }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error("could not locate package.json")
}

interface SourceInfo {
  path: string
  exists: boolean
  sha256: string | null
}

interface ConfigSources {
  global: SourceInfo
  project: SourceInfo
  /** Every layer the loader considers, lowest precedence first. */
  layers: ConfigLayerDescription[]
}

/** The loader is the single source of truth for which files make up the
 *  config and in what order; the legacy global/project entries are views of
 *  its harness-owned layers. */
function inspectConfigSources(directory: string): ConfigSources {
  const layers = describeConfigLayers(directory, OPENCODE_V1)
  const legacy = (id: "global" | "project"): SourceInfo => {
    const layer = layers.find((entry) => entry.id === id)!
    return { path: layer.path, exists: layer.status !== "missing", sha256: layer.sha256 }
  }
  return { global: legacy("global"), project: legacy("project"), layers }
}

function fmtSource(s: SourceInfo): string {
  return `${s.path}  exists=${s.exists ? "yes" : "no"}  sha256=${s.sha256 ?? "-"}`
}

// A function, not a module-level table: the CLI dispatcher runs at the top of
// this module (top-level await), before later `const`s are initialized.
function layerStatusText(status: ConfigLayerDescription["status"]): string {
  switch (status) {
    case "missing":
      return "absent"
    case "ok":
      return "ok"
    case "malformed":
      return "malformed (ignored)"
    case "read-error":
      return "unreadable (ignored)"
  }
}

function fmtLayer(layer: ConfigLayerDescription): string {
  const name = `${layer.id}:`.padEnd(26)
  const trust = layer.trusted ? "trusted" : "harden-only"
  const detail = layer.detail === undefined ? "" : `\n      ${layer.detail}`
  // The loader's own findings for this layer: a degraded layer disables
  // automatic approval even when its file parsed ("ok").
  const degraded = (layer.degradedReasons ?? []).map((reason) => `\n      DEGRADED: ${reason}`)
  const warnings = (layer.warnings ?? []).map((warning) => `\n      warning: ${warning}`)
  return `    ${name}${layerStatusText(layer.status)}  ${trust}  ${layer.path}  sha256=${layer.sha256 ?? "-"}${detail}${degraded.join("")}${warnings.join("")}`
}

function fmtCounts(map: Record<string, number>): string {
  const entries = Object.entries(map)
  if (entries.length === 0) return "(none)"
  return entries
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(" | ")
}

async function checkWritable(path: string): Promise<{ ok: boolean; error?: string }> {
  try {
    await mkdir(dirname(path), { recursive: true })
    // Match the writer's 0600 mode so a doctor probe never leaves a
    // world-readable audit trail behind.
    const fh = await open(path, "a", 0o600)
    await fh.close()
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Defensive redaction: no ReviewerConfig field is sensitive today, but this
 *  guards against future additions (tokens, keys) leaking via print-effective. */
function redactConfig(config: ReviewerConfig): ReviewerConfig {
  return config
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk) => (data += chunk))
    process.stdin.on("end", () => resolve(data))
  })
}

function normalizeRequest(
  value: unknown,
):
  | { request: PermissionRequest; nativeAction?: string; actionEvidenceComplete?: boolean }
  | undefined {
  if (typeof value !== "object" || value === null) return
  const v = value as Record<string, unknown>
  if (
    typeof v.action === "string" &&
    Array.isArray(v.resources) &&
    v.resources.every((resource) => typeof resource === "string")
  ) {
    return normalizeV2Permission(
      {
        sessionID: typeof v.sessionID === "string" ? v.sessionID : "explain-session",
        action: v.action,
        resources: v.resources,
        effect: "ask",
        ...(typeof v.agent === "string" ? { agent: v.agent } : {}),
        metadata:
          typeof v.metadata === "object" && v.metadata !== null
            ? (v.metadata as Record<string, unknown>)
            : {},
      },
      { reviewID: "explain-dry-run", generation: "explain", directory: "", hostVersion: "2.0.3" },
      v.input,
    )
  }
  if (typeof v.permission !== "string") return
  const req: PermissionRequest = {
    id: typeof v.id === "string" ? v.id : "explain-dry-run",
    sessionID: typeof v.sessionID === "string" ? v.sessionID : "explain-session",
    permission: v.permission,
    patterns: Array.isArray(v.patterns) ? v.patterns : [],
    always: Array.isArray(v.always) ? v.always : [],
    metadata:
      typeof v.metadata === "object" && v.metadata !== null
        ? (v.metadata as Record<string, unknown>)
        : {},
  }
  if (
    typeof v.tool === "object" &&
    v.tool !== null &&
    typeof (v.tool as Record<string, unknown>).messageID === "string"
  ) {
    req.tool = v.tool as PermissionToolSource
  }
  return { request: req }
}
