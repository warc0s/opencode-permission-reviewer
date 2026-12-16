import { interpreterFamily } from "./interpreter-family.ts"

/*
 * Which local files an interpreter command runs.
 *
 * Each runtime spells its options differently, and attaching the wrong file is
 * worse than attaching none: the reviewer would judge code that does not run.
 * An option that takes the program from elsewhere ends the search.
 */

const words = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/).filter(Boolean))

/** Short options of the interpreters that cluster them (`-Im`, `-euo`). */
interface ClusteredOptions {
  /** The program comes from the option, its input, or a module search. */
  stop: string
  /** Takes a value: the rest of the cluster, or the next word. */
  value: string
  /** The rest of the cluster is the value, even when empty. */
  attached: string
  /** Long options with a separate value. */
  long?: ReadonlySet<string>
}

const CLUSTERED: Record<string, ClusteredOptions> = {
  python: { stop: "cmhV?", value: "WX", attached: "", long: words("--check-hash-based-pycs") },
  sh: { stop: "cs", value: "", attached: "", long: words("--rcfile --init-file") },
  perl: { stop: "eEhvVS", value: "I", attached: "CdDFimMx" },
  ruby: {
    stop: "ehSCX",
    value: "EIr",
    attached: "FixWKT",
    long: words("--encoding --external-encoding --internal-encoding"),
  },
}

interface RuntimeOptions {
  value: ReadonlySet<string>
  /** The value names a module that runs before the script. */
  preload: ReadonlySet<string>
  /** The program comes from elsewhere, or its directory changes. */
  stop: ReadonlySet<string>
  /** Subcommands whose first operand is the file to run. */
  fileSubcommands?: ReadonlySet<string>
  /** Subcommands whose operand is never a local file. */
  otherSubcommands?: ReadonlySet<string>
  /** Without a subcommand, only a path-like operand is a file. */
  requiresPath?: boolean
}

const NODE_VALUES = `
  -C --conditions --allow-fs-read --allow-fs-write --build-snapshot-config --cpu-prof-dir
  --cpu-prof-interval --cpu-prof-name --diagnostic-dir --disable-proto --disable-warning
  --dns-result-order --env-file --env-file-if-exists --experimental-default-type
  --experimental-sea-config --heap-prof-dir --heap-prof-interval --heap-prof-name
  --heapsnapshot-near-heap-limit --heapsnapshot-signal --icu-data-dir --input-type
  --inspect-port --inspect-publish-uid --localstorage-file --max-http-header-size
  --max-old-space-size --max-old-space-size-percentage --max-semi-space-size
  --network-family-autoselection-attempt-timeout --openssl-config --redirect-warnings
  --report-dir --report-directory --report-filename --report-signal --secure-heap
  --secure-heap-min --snapshot-blob --stack-size --stack-trace-limit --test-concurrency
  --test-coverage-branches --test-coverage-exclude --test-coverage-functions
  --test-coverage-include --test-coverage-lines --test-global-setup --test-name-pattern
  --test-random-seed --test-reporter --test-reporter-destination --test-rerun-failures
  --test-shard --test-skip-pattern --test-timeout --title --tls-cipher-list --tls-keylog
  --trace-event-categories --trace-event-file-pattern --trace-require-module
  --unhandled-rejections --use-largepages --v8-pool-size --watch-kill-signal --watch-path`
const NODE_PRELOADS = "-r --require --import --loader --experimental-loader"
const NODE_STOPS = "--eval --print --run --help --version -h -v -i --interactive"

const RUNTIMES: Record<string, RuntimeOptions> = {
  node: {
    value: words(NODE_VALUES),
    preload: words(NODE_PRELOADS),
    stop: words(NODE_STOPS),
    otherSubcommands: words("inspect"),
  },
  tsx: {
    value: words(`${NODE_VALUES} --tsconfig --include --exclude --ignore`),
    preload: words(NODE_PRELOADS),
    stop: words(NODE_STOPS),
    fileSubcommands: words("watch"),
  },
  bun: {
    value: words(`
      -F --filter --elide-lines --shell --env-file --tsconfig-override --watch-kill-signal
      --cpu-prof-name --cpu-prof-dir --cpu-prof-interval --heap-prof-name --heap-prof-dir
      --heap-prof-interval --install --port --conditions --fetch-preconnect
      --max-http-header-size --dns-result-order --redirect-warnings --disable-warning --title
      --unhandled-rejections --console-depth --user-agent --cron-title --cron-period
      --main-fields --extension-order -d --define --drop --feature -l --loader --jsx-factory
      --jsx-fragment --jsx-import-source --jsx-runtime`),
    preload: words("-r --preload --require --import"),
    stop: words("--eval --print --cwd --config -c --help --version -h -v -i"),
    fileSubcommands: words("run"),
    otherSubcommands: words(
      "add build create install link pm publish remove test unlink update x exec repl init",
    ),
  },
  deno: {
    value: words(`
      -c --config --import-map --importmap --conditions --location --cert --ext --seed -L
      --log-level --minimum-dependency-age --min-dep-age --inspect-publish-uid
      --cpu-prof-dir --cpu-prof-name --cpu-prof-interval --lock --port --host`),
    preload: words("--preload"),
    stop: words("--eval --print --help --version -h -v -V"),
    fileSubcommands: words("run serve watch"),
    requiresPath: true,
  },
}

/** Interpreters that read scripts like another one. */
const SAME_OPTIONS: ReadonlyMap<string, string> = new Map([
  ...["bash", "dash", "ksh", "ksh93", "ash", "mksh", "rbash", "zsh"].map(
    (name) => [name, "sh"] as const,
  ),
  ["nodejs", "node"],
])

/** A word that names a file. A bare word may be a manifest script or a package,
 *  and a scheme (`https:`, `npm:`) is never a local path. */
function isPathLike(word: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:/i.test(word)) return false
  return word.includes("/") || /\.[mc]?[jt]sx?$/i.test(word)
}

function clusteredScript(words: ReadonlyArray<string>, options: ClusteredOptions, shell: boolean) {
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index]!
    if (word === "-") return
    if (word === "--") return words[index + 1]
    if (word.startsWith("--")) {
      if (word === "--help" || word === "--version") return
      if (options.long?.has(word)) index += 1
      continue
    }
    if (!(word.startsWith("-") || (shell && word.startsWith("+")))) return word
    for (let at = 1; at < word.length; at += 1) {
      const letter = word[at]!
      if (options.stop.includes(letter) && word[0] === "-") return
      // A shell takes the option name from the next word: `-euo pipefail`.
      if (shell && (letter === "o" || letter === "O")) index += 1
      if (options.attached.includes(letter)) break
      if (options.value.includes(letter)) {
        if (at === word.length - 1) index += 1
        break
      }
    }
  }
  return
}

function runtimeScripts(words: ReadonlyArray<string>, options: RuntimeOptions): string[] {
  const preloads: string[] = []
  let subcommand = false
  let tests = false
  let optionsEnded = false
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index]!
    if (!optionsEnded && word.startsWith("-")) {
      if (word === "--") {
        optionsEnded = true
        continue
      }
      const name = word.split("=", 1)[0]!
      if (word === "-" || options.stop.has(name) || /^-[ep]/.test(word)) return []
      if (name === "--test") tests = true
      const isPreload = options.preload.has(name)
      if (!isPreload && !options.value.has(name)) continue
      const value = word === name ? words[(index += 1)] : word.slice(name.length + 1)
      if (isPreload && value !== undefined && /^(?:\.{0,2}\/|~\/)/.test(value)) preloads.push(value)
      continue
    }
    if (!subcommand && options.fileSubcommands?.has(word)) {
      subcommand = true
      continue
    }
    if (tests) return [...preloads, ...words.slice(index).filter(isPathLike)]
    if (options.otherSubcommands?.has(word)) return []
    const isFile = isPathLike(word) || !(subcommand || options.requiresPath)
    return isFile ? [...preloads, word] : []
  }
  return []
}

/** The files that an interpreter command runs, as written. Empty when there is
 *  none or it cannot be told, and for names that depend on shell expansion. */
export function executedScripts(command: ReadonlyArray<string>, name: string): string[] {
  const family = interpreterFamily(name)
  const interpreter = SAME_OPTIONS.get(family) ?? family
  const runtime = RUNTIMES[interpreter]
  const clustered = CLUSTERED[interpreter]
  const scripts =
    runtime !== undefined
      ? runtimeScripts(command, runtime)
      : clustered !== undefined
        ? [clusteredScript(command, clustered, interpreter === "sh")]
        : []
  return scripts.filter(
    (script): script is string => script !== undefined && !/[$`*?{}<>[]/.test(script),
  )
}
