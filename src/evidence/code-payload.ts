import { SHELL_BINARIES } from "../shell-lexer.ts"
import { interpreterFamily } from "./interpreter-family.ts"

/** Language names for shell script, beyond the shells' own names. */
const SHELL_LANGUAGES = new Set([...SHELL_BINARIES, "shell", "shellscript"])

/** The command line that runs a language's code given inline, as an agent
 *  would write it for the bash tool. */
const INLINE_INTERPRETERS = new Map<string, string>([
  ["python", "python3 -c"],
  ["py", "python3 -c"],
  ["javascript", "node -e"],
  ["js", "node -e"],
  ["node", "node -e"],
  ["nodejs", "node -e"],
  ["typescript", "tsx -e"],
  ["ts", "tsx -e"],
  ["ruby", "ruby -e"],
  ["rb", "ruby -e"],
  ["perl", "perl -e"],
  ["php", "php -r"],
  ["lua", "lua -e"],
  ["r", "Rscript -e"],
  ["julia", "julia -e"],
])

/** Code that a code-execution tool runs, as `{ code, language }` input.
 *  - `shell`: the code is a shell command line.
 *  - `interpreter`: a known language; `command` is the inline-code command
 *    that would run the same code, such as `python3 -c '…'`.
 *  - `unknown`: what runs the code is not known. */
export type CodePayload =
  | { kind: "shell"; code: string; command: string }
  | { kind: "interpreter"; code: string; command: string }
  | { kind: "unknown"; code: string; command: string }

function singleQuoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function codePayload(input: unknown): CodePayload | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return
  const { code, language } = input as Record<string, unknown>
  if (typeof code !== "string" || code.trim() === "") return
  const name = typeof language === "string" ? language.trim().toLowerCase() : ""
  if (SHELL_LANGUAGES.has(name)) return { kind: "shell", code, command: code }
  const interpreter = INLINE_INTERPRETERS.get(interpreterFamily(name))
  if (interpreter !== undefined)
    return { kind: "interpreter", code, command: `${interpreter} ${singleQuoted(code)}` }
  // Unclear what runs it: the shell checks still read it, so a shell command
  // under an unexpected label meets them.
  return { kind: "unknown", code, command: code }
}
