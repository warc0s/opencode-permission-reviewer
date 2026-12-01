/** Minimal JSONC (JSON with comments) parser with zero dependencies.
 *
 * Strips line comments, block comments, and trailing commas (all in a single
 * string-aware pass), then delegates to `JSON.parse`. String contents are
 * preserved verbatim — comment markers and trailing-comma patterns inside
 * strings are NOT stripped.
 *
 * The config loader reads every layer (shared, harness-owned global, neutral
 * and harness-owned project files; see `src/config/loader.ts`) through the
 * strict variant below. This lenient one returns `{}` on parse failure, for
 * callers where a malformed file should degrade to defaults rather than crash.
 */
export function parseJsonc(text: string): Record<string, unknown> {
  try {
    return parseJsoncStrict(text)
  } catch {
    return {}
  }
}

/** Strict variant used by the config loader: throws on a syntax error or on a
 *  top-level non-object so callers can distinguish a malformed config file
 *  (worth warning about) from a missing one (the common case). */
export function parseJsoncStrict(text: string): Record<string, unknown> {
  const stripped = stripCommentsAndTrailingCommas(text)
  const parsed: unknown = JSON.parse(stripped)
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("top-level value is not a JSON object")
  }
  return parsed as Record<string, unknown>
}

/** Strip JSONC comments and trailing commas while preserving string contents.
 *  Trailing commas are handled in the same pass as comments (both are
 *  string-aware), so a `,}` inside a string value is never corrupted.
 *
 *  Linear in the input: output characters are collected in an array and a
 *  trailing comma is dropped by truncating that array at the remembered index
 *  of the comma, instead of slicing a growing string (which made a file full
 *  of trailing commas quadratic to load). */
export function stripCommentsAndTrailingCommas(input: string): string {
  const out: string[] = []
  let i = 0
  const len = input.length
  // Tracks the last non-whitespace character appended to `out`. Used to detect
  // trailing commas: when we encounter `}` or `]`, we check if the last real
  // character was `,` and remove it.
  let lastReal = ""
  // Index in `out` of the comma that set `lastReal`. Only " \t\n\r" can follow
  // it in `out` (anything else would have replaced `lastReal`), so it is the
  // last comma of the output, exactly what a backward scan would find.
  let lastCommaAt = -1
  const append = (ch: string) => {
    out.push(ch)
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      lastReal = ch
      if (ch === ",") lastCommaAt = out.length - 1
    }
  }

  while (i < len) {
    const ch = input[i]!
    const next = input[i + 1]

    // String literal — copy verbatim until the closing quote.
    if (ch === '"') {
      append(ch)
      i += 1
      while (i < len) {
        const c = input[i]!
        append(c)
        if (c === "\\" && i + 1 < len) {
          append(input[i + 1]!)
          i += 2
          continue
        }
        i += 1
        if (c === '"') break
      }
      continue
    }

    // Line comment.
    if (ch === "/" && next === "/") {
      i += 2
      while (i < len && input[i] !== "\n") i += 1
      continue
    }

    // Block comment.
    if (ch === "/" && next === "*") {
      i += 2
      while (i < len && !(input[i] === "*" && input[i + 1] === "/")) i += 1
      i += 2
      continue
    }

    // Structural close: if the last real character was a trailing comma,
    // remove it (and the whitespace after it) before appending the closing
    // brace/bracket.
    if ((ch === "}" || ch === "]") && lastReal === ",") {
      out.length = lastCommaAt
      lastReal = ""
    }

    append(ch)
    i += 1
  }

  return out.join("")
}
