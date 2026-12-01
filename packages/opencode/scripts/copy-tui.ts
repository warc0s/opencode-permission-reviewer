/**
 * Ship the TUI entry as raw TypeScript/TSX (not a prebundled JS file).
 *
 * OpenCode's host compiles plugin `.tsx` with its own babel-preset-solid
 * pipeline and rewrites `solid-js` / `@opentui/*` imports onto the single
 * embedded runtime. A tsup/esbuild bundle of the same sources produces JSX
 * shapes the host renderer does not consume, so the overlay never paints
 * even though the module loads cleanly. Working TUI plugins ship raw TSX
 * for this reason.
 *
 * Only the TUI graph is copied, including the shared config loader but not
 * the server engine. Engine modules come from the private core workspace and
 * their `@permission-reviewer/core/...` specifiers are rewritten to relative
 * paths, so dist/tui/ is self-contained.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, posix, relative, resolve, sep } from "node:path"

const root = join(import.meta.dir, "..")
const core = join(root, "..", "core", "src")
const out = join(root, "dist", "tui")

// [base directory, source path, destination under dist/tui]. Engine modules
// come from the private core workspace and land at the same relative path
// they have inside packages/core/src, so the rewritten specifiers below can
// point at them with plain relative paths.
const files = [
  [root, "src/tui.tsx", "tui.tsx"],
  [root, "src/ui/components.tsx", "ui/components.tsx"],
  [root, "src/ui/v2.tsx", "ui/v2.tsx"],
  [root, "src/ui/rpc.ts", "ui/rpc.ts"],
  [core, "config.ts", "config.ts"],
  [core, "config/loader.ts", "config/loader.ts"],
  [core, "config/jsonc.ts", "config/jsonc.ts"],
  [core, "core/harness.ts", "core/harness.ts"],
  [core, "ui-protocol.ts", "ui-protocol.ts"],
  [root, "src/ui-state.ts", "ui-state.ts"],
  [core, "types.ts", "types.ts"],
  [root, "src/opencode/event-normalizer.ts", "opencode/event-normalizer.ts"],
] as const

rmSync(out, { recursive: true, force: true })

// The host compiles these files itself and cannot resolve the private
// workspace package, so every `@permission-reviewer/core/<path>` specifier
// becomes a relative path to the copied engine module.
const WORKSPACE_SPECIFIER = /(["'])@permission-reviewer\/core\/([^"']+)\1/g

for (const [base, from, to] of files) {
  const dest = join(out, to)
  mkdirSync(dirname(dest), { recursive: true })
  cpSync(join(base, from), dest)
  const source = readFileSync(dest, "utf8")
  const rewritten = source.replace(WORKSPACE_SPECIFIER, (_match, quote: string, path: string) => {
    let specifier = relative(dirname(dest), join(out, path)).split(sep).join(posix.sep)
    if (!specifier.startsWith(".")) specifier = `./${specifier}`
    return `${quote}${specifier}${quote}`
  })
  if (rewritten !== source) writeFileSync(dest, rewritten)
}

// Fail the build when the curated graph omits a runtime dependency. The host
// compiles these sources at runtime, so a missing file would otherwise escape
// the build and surface only when OpenCode starts. Bun's scanner deliberately
// excludes type-only imports, which do not need a shipped runtime module.
const ts = new Bun.Transpiler({ loader: "ts" })
const tsx = new Bun.Transpiler({ loader: "tsx" })
for (const [, , to] of files) {
  const source = readFileSync(join(out, to), "utf8")
  // No workspace specifier may survive, type-only ones included.
  if (source.includes("@permission-reviewer/")) {
    throw new Error(`Unrewritten workspace specifier in dist/tui/${to}`)
  }
  const imports = (to.endsWith(".tsx") ? tsx : ts).scan(source).imports
  for (const imported of imports) {
    if (!imported.path.startsWith(".")) continue
    const dependency = resolve(dirname(join(out, to)), imported.path)
    if (!existsSync(dependency)) {
      throw new Error(`Missing TUI dependency ${imported.path} imported by ${to}`)
    }
  }
}
