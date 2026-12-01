import { spawn, type ChildProcess } from "node:child_process"
import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs"
import { delimiter, isAbsolute, join, relative, resolve } from "node:path"

/**
 * Process plumbing for the OpenCode reviewer backend (`opencode-reviewer.ts`):
 * where the `opencode` binary comes from, the environment it runs with, and a
 * bounded executor. The executor is a port (`OpenCodeExec`) so tests inject a
 * fake one; nothing here has a test-only switch.
 */

export interface OpenCodeExecRequest {
  /** Absolute path of the binary (never resolved through PATH here). */
  command: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  /** Written to stdin, then stdin is closed. Untrusted text travels only here. */
  stdin?: string | undefined
  timeoutMs: number
  /** Aborting kills the process tree like the timeout does. */
  signal: AbortSignal
  maxStdoutBytes: number
  maxStderrBytes: number
}

export interface OpenCodeExecResult {
  /** null when the process was killed or never started. */
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  /** Which stream exceeded its bound (the process was killed). */
  overflow?: "stdout" | "stderr" | undefined
  /** The process could not be started (for example ENOENT). */
  spawnError?: string | undefined
}

export type OpenCodeExec = (request: OpenCodeExecRequest) => Promise<OpenCodeExecResult>

/** Process groups still running. The hook can exit early (its watchdog
 *  answers before agy's timeout); a detached group would outlive it. */
const runningGroups = new Set<number>()
let exitHookInstalled = false
function trackGroup(pid: number): void {
  runningGroups.add(pid)
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once("exit", () => {
    for (const group of runningGroups) {
      try {
        process.kill(-group, "SIGKILL")
      } catch {
        // Already gone.
      }
    }
  })
}

/** How long to keep reading after the process exits: a descendant that
 *  inherited the pipes must not hold the review open. */
const DRAIN_AFTER_EXIT_MS = 100

/**
 * Spawn the binary in its own process group, feed stdin, and collect bounded
 * output. The timeout, the abort signal and an overflowing stream all kill the
 * whole group with SIGKILL. Never rejects.
 */
export const spawnOpenCode: OpenCodeExec = (request) =>
  new Promise((done) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let aborted = false
    let overflow: OpenCodeExecResult["overflow"]
    let exitCode: number | null = null
    let settled = false
    let child: ChildProcess | undefined
    let drain: ReturnType<typeof setTimeout> | undefined

    const killTree = () => {
      const pid = child?.pid
      if (pid === undefined) return
      runningGroups.delete(pid)
      try {
        // Negative pid: the whole process group created by `detached`.
        process.kill(-pid, "SIGKILL")
      } catch {
        try {
          child?.kill("SIGKILL")
        } catch {
          // Already gone.
        }
      }
    }
    const finish = (spawnError?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (child?.pid !== undefined && exitCode !== null) runningGroups.delete(child.pid)
      if (drain !== undefined) clearTimeout(drain)
      request.signal.removeEventListener("abort", onAbort)
      child?.stdout?.destroy()
      child?.stderr?.destroy()
      child?.unref()
      done({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        aborted,
        ...(overflow === undefined ? {} : { overflow }),
        ...(spawnError === undefined ? {} : { spawnError }),
      })
    }
    const stop = () => {
      killTree()
      finish()
    }
    const onAbort = () => {
      aborted = true
      stop()
    }
    const timer = setTimeout(
      () => {
        timedOut = true
        stop()
      },
      Math.max(1, request.timeoutMs),
    )
    if (request.signal.aborted) {
      aborted = true
      finish()
      return
    }
    request.signal.addEventListener("abort", onAbort, { once: true })
    try {
      child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: { ...request.env },
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
        windowsHide: true,
        shell: false,
      })
    } catch (error) {
      finish(error instanceof Error ? error.message : String(error))
      return
    }
    if (child.pid !== undefined) trackGroup(child.pid)
    child.on("error", (error) => finish(error.message))
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > request.maxStdoutBytes) {
        overflow = "stdout"
        stop()
        return
      }
      stdout.push(chunk)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled) return
      stderrBytes += chunk.length
      if (stderrBytes > request.maxStderrBytes) {
        overflow = "stderr"
        stop()
        return
      }
      stderr.push(chunk)
    })
    child.on("exit", (code) => {
      exitCode = code
      drain = setTimeout(() => finish(), DRAIN_AFTER_EXIT_MS)
    })
    child.on("close", (code) => {
      if (exitCode === null) exitCode = code
      finish()
    })
    child.stdin?.on("error", () => {
      // EPIPE when the process exits before reading; its exit status decides.
    })
    child.stdin?.end(request.stdin ?? "")
  })

/** Whether `path` is `root` or inside it. */
export function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * The directories the reviewed workspace controls, as given and resolved.
 * A root that is the home directory or one of its ancestors is dropped: it
 * would exclude every per-user location (and binary) the reviewer has.
 */
export function workspaceRoots(roots: readonly string[], home: string): string[] {
  const homes = [resolve(home), realpathOrSelf(home)]
  const result = new Set<string>()
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue
    for (const candidate of [resolve(root), realpathOrSelf(root)]) {
      if (homes.some((entry) => isWithin(entry, candidate))) continue
      result.add(candidate)
    }
  }
  return [...result]
}

function insideAny(path: string, roots: readonly string[]): boolean {
  const resolved = [resolve(path), realpathOrSelf(path)]
  return roots.some((root) => resolved.some((entry) => isWithin(entry, root)))
}

/** PATH entries the reviewer may use: absolute and outside the workspace. */
export function trustedPathEntries(path: string | undefined, roots: readonly string[]): string[] {
  const entries: string[] = []
  for (const entry of (path ?? "").split(delimiter)) {
    if (!entry || !isAbsolute(entry) || insideAny(entry, roots)) continue
    if (!entries.includes(entry)) entries.push(entry)
  }
  return entries
}

/**
 * The real path of the first executable `opencode` on the trusted PATH
 * entries, or undefined. A candidate whose real path lies inside the
 * workspace is skipped.
 */
export function locateOpenCode(
  env: Readonly<Record<string, string | undefined>>,
  roots: readonly string[],
): string | undefined {
  for (const dir of trustedPathEntries(env.PATH, roots)) {
    const candidate = join(dir, "opencode")
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, fsConstants.X_OK)
      const real = realpathSync(candidate)
      if (insideAny(real, roots)) continue
      return real
    } catch {
      continue
    }
  }
  return undefined
}

/** Base directories OpenCode uses to find its service, credentials and
 *  config; passed on only when absolute and outside the workspace. */
const PASSTHROUGH_DIRS = [
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
] as const

/**
 * The complete environment of every `opencode` process: HOME, the trusted
 * PATH entries, the XDG base directories, a fixed locale and no colors.
 * Nothing else from the hook's environment (API keys, OPENCODE_* overrides,
 * proxies) is passed on.
 */
export function openCodeEnv(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  roots: readonly string[],
): Record<string, string> {
  const result: Record<string, string> = {
    HOME: home,
    PATH: trustedPathEntries(env.PATH, roots).join(delimiter),
    LANG: "C.UTF-8",
    NO_COLOR: "1",
  }
  for (const name of PASSTHROUGH_DIRS) {
    const value = env[name]
    if (value && isAbsolute(value) && !insideAny(value, roots)) result[name] = value
  }
  return result
}
