import { relative, resolve } from "node:path"
import { expandStart, FILE_PERMISSIONS, physicalPath } from "../protected-config.ts"
import type { PermissionRequest, PolicyRule } from "../types.ts"

/** Permissions whose resources are paths, not commands, URLs, or names. */
const PATH_PERMISSIONS = new Set([...FILE_PERMISSIONS, "read", "list"])

/** Names that hosts and their tools give to the same permission. */
const ACTION_NAMES: Record<string, string> = {
  shell: "bash",
  subagent: "task",
  write: "edit",
  patch: "edit",
  apply_patch: "edit",
  multiedit: "edit",
}

/** A request with more paths than this fails its review instead of delaying it. */
const MAX_PATHS = 2_000

/** What a request acts on, as the `action` and `resource` conditions see it. */
export interface PolicyTarget {
  action: string
  paths: boolean
  /** Each resource, in every form a pattern may name it by. */
  resources: string[][]
}

const slashes = (path: string) => path.replace(/\\/g, "/")

/** V1 names only the source of a moved file in the request's patterns. */
function moveDestinations(request: PermissionRequest): string[] {
  const { files } = request.metadata
  if (!Array.isArray(files)) return []
  return files
    .map((file: { movePath?: unknown } | null) => file?.movePath)
    .filter((path): path is string => typeof path === "string" && path !== "")
}

/** Resolve the resources of a request, so a path matches however it was written:
 *  relative to the session directory or the worktree, absolute, with `..`, or
 *  through a link. */
export async function resolvePolicyTarget(
  request: PermissionRequest,
  context: { directory: string; worktree: string },
  rules: ReadonlyArray<PolicyRule>,
): Promise<PolicyTarget> {
  const action = request.permission
  const paths = PATH_PERMISSIONS.has(action)
  if (!rules.some((rule) => rule.when?.resource !== undefined))
    return { action, paths, resources: [] }
  if (!paths) return { action, paths, resources: request.patterns.map((pattern) => [pattern]) }

  const stated = new Set([...request.patterns, ...moveDestinations(request)])
  if (stated.size > MAX_PATHS) throw new Error("Too many paths to check against the policy rules")
  const bases = [context.directory, context.worktree]
  const roots = new Set([...bases, ...(await Promise.all(bases.map(physicalPath)))])
  const resources: string[][] = []
  for (const value of stated) {
    const forms = new Set([slashes(value)])
    for (const base of bases) {
      const path = resolve(base, expandStart(value))
      for (const candidate of [path, await physicalPath(path)]) {
        forms.add(slashes(candidate))
        for (const root of roots) forms.add(slashes(relative(root, candidate)))
      }
    }
    resources.push([...forms])
  }
  return { action, paths, resources }
}

/** Whole-value match with the wildcards of OpenCode permissions: `*` is any text,
 *  `/` included, and `?` is one character. It never backtracks further than the
 *  last `*`, so a pattern from a repository cannot stall the host. */
function globMatches(pattern: string, text: string): boolean {
  let p = 0
  let t = 0
  let star = -1
  let resume = 0
  while (t < text.length) {
    if (pattern[p] === "*") {
      star = p
      p += 1
      resume = t
    } else if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p += 1
      t += 1
    } else if (star >= 0) {
      p = star + 1
      resume += 1
      t = resume
    } else return false
  }
  while (pattern[p] === "*") p += 1
  return p === pattern.length
}

/** Case is ignored because the default macOS and Windows filesystems do. */
const matchesText = (pattern: string, text: string) =>
  globMatches(pattern.toLowerCase(), text.toLowerCase())

export function matchesAction(target: PolicyTarget, patterns: ReadonlyArray<string>): boolean {
  const canonical = (name: string) => ACTION_NAMES[name.toLowerCase()] ?? name
  return patterns.some((pattern) => matchesText(canonical(pattern), canonical(target.action)))
}

/** Whether the patterns cover one resource of the request, or `every` one. */
export function matchesResources(
  target: PolicyTarget,
  patterns: ReadonlyArray<string>,
  every: boolean,
): boolean {
  const wanted = patterns.flatMap((pattern) => {
    if (target.paths) return [slashes(expandStart(pattern)).replace(/^(?:\.\/)+/, "")]
    // As in OpenCode, `git push *` also names the command without arguments.
    return pattern.endsWith(" *") ? [pattern, pattern.slice(0, -2)] : [pattern]
  })
  const covered = (forms: string[]) =>
    forms.some((form) => wanted.some((pattern) => matchesText(pattern, form)))
  return every
    ? target.resources.length > 0 && target.resources.every(covered)
    : target.resources.some(covered)
}
