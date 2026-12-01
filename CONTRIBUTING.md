# Contributing

Thanks for considering a contribution. This plugin makes automated safety
decisions, so changes need to be deliberate and well-tested.

## Setup

```bash
git clone https://github.com/Warc0s/opencode-permission-reviewer.git
cd opencode-permission-reviewer
git switch dev
bun install
bun run check   # format + lint + build + typecheck + tests — must pass before any push
```

## Repository layout

The repository is a Bun workspace. Run every command from the repository
root unless noted otherwise.

| Path                   | What it is                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `packages/core`        | Harness-independent review engine (`@permission-reviewer/core`, private, bundled into each adapter) |
| `packages/opencode`    | OpenCode V1/V2 plugin, TUI, and CLI; published to npm as `opencode-permission-reviewer`             |
| `packages/antigravity` | Antigravity (agy) hook adapter, `antigravity-permission-reviewer`; not published yet                |
| `tests/`               | Root workspace guards (`core-boundary`, `workspace-manifests`, release and workflow checks)         |
| `scripts/`             | Root tooling (`check-coverage.ts`, `release-metadata.ts`, `stage-package-files.ts`)                 |
| `benchmarks/`          | Synthetic model benchmark, separate from the packages                                               |

Each package keeps its sources in `src/` and its tests in `tests/`. Adapters
import the engine only as `@permission-reviewer/core/<path>.ts`; see
[`ARCHITECTURE.md`](./ARCHITECTURE.md) for the boundary rules the root tests
enforce.

Useful commands:

```bash
bun run check           # format:check, lint, build, typecheck, every test
bun test                # every test in the workspace
bun run test:coverage   # tests with coverage, then scripts/check-coverage.ts
bun run test:stress     # packages/opencode/tests/stress.test.ts only
bun run test:package    # packages/opencode/tests/package-smoke.test.ts (build + pack)
bun run build           # build packages/opencode and packages/antigravity
cd packages/core && bun test   # one package's tests (also works in the others)
```

## Before you open a PR

Create your branch from `dev` and open your contribution PR against `dev`.
GitHub defaults to `main`, so select `dev` as the base branch explicitly.
Maintainers promote validated changes from `dev` to `main` through a separate
PR; releases are cut from `main`.

1. **`bun run check` is green** (format, lint, build, typecheck, and the full
   test suite, including the stress suite). Do not disable tests to make this pass.
2. **No personal data or secrets in code or tests.** Use clearly-synthetic
   fixtures (e.g. `sk-syntheticcredential...`, documentation IP ranges
   `192.0.2.x` / `203.0.113.x` / `198.51.100.x`, `*.invalid` hostnames). Never
   commit real tokens, keys, personal filesystem paths, or internal codenames.
3. **Safety changes need tests.** Any change to `decision.ts`, `policy.ts`,
   `emergency-brake.ts` (in `packages/core/src/`), or the runtime enforcement path must include tests
   that demonstrate the invariant (e.g. critical risk can never be approved).
4. **Keep behavior changes backward-compatible** unless you're intentionally
   bumping a version pin or an enforcement invariant, and say so in the PR.
5. **Keep user-facing strings in English.** The policy and reviewer prompts are
   English; runtime/UI messages should be too so the plugin is usable globally.

## Areas that need care

- `packages/core/src/decision.ts` / `packages/core/src/policy.ts` /
  `packages/core/src/emergency-brake.ts` — these encode safety invariants. Document the reasoning for any change.
- The v1 adapter and isolated reply transport
  (`packages/opencode/src/opencode/v1-adapter.ts`,
  `packages/opencode/src/opencode/reply-transport.ts`) reach into
  OpenCode's authenticated SDK transport; changes there must keep the graceful
  "refusing unsafe partial startup" behavior.
- The reviewer has no operational tools. V2 exposes only its schema-validated
  result tool in its isolated location; never add operational or MCP access.
- Maintain both real-host pytest harnesses under
  `packages/opencode/tests/compatibility`. Their
  profiles and synthetic model providers must not inherit user configuration
  or credentials. Pin host versions and integrity, and verify server and TUI
  loading after a fresh build. See [Migration](./MIGRATION.md).
- The TUI entry must stay **raw TSX** (see [Build output](#build-output-dist)
  below). Do not reintroduce a prebundled `dist/tui.js`.

## Build output (`dist/`)

- `bun run build` (from the root) builds both adapters. For OpenCode it runs
  tsup to bundle the server and CLI into `packages/opencode/dist/index.js` and
  `packages/opencode/dist/explain.js`, then runs
  `packages/opencode/scripts/copy-tui.ts` to copy the slim TUI source graph
  into `packages/opencode/dist/tui/` as **raw TSX**, rewriting
  `@permission-reviewer/core/...` specifiers to relative paths. It then copies
  the root `README.md`, `MIGRATION.md`, `CHANGELOG.md`, `NOTICE`, `LICENSE`,
  and `SECURITY.md` into `packages/opencode/` for the tarball (gitignored
  copies; edit the root files). For Antigravity it bundles
  `packages/antigravity/dist/cli.js`.
- The TUI must stay unbundled: OpenCode's host compiles plugin `.tsx` with its
  own Solid/OpenTUI pipeline, and a prebundled TUI does not render. When you
  touch the TUI, keep the file list in `packages/opencode/scripts/copy-tui.ts`
  in sync with the imports of `packages/opencode/src/tui.tsx` and its copied
  modules (no server engine, no `node:` builtins).
- `dist/` is gitignored and rebuilt explicitly with `bun run build`: installs
  run no lifecycle scripts (the package declares none), so never rely on
  `bun install` producing `dist/`; never commit build output.
  `packages/opencode/tests/package-smoke.test.ts` builds, packs, and verifies the tarball ships
  exactly the expected set (including the raw TUI files and the absence of a
  prebundled TUI).

## Live (end-to-end) testing

`packages/opencode/tests/live-harness.ts` runs against a real OpenCode server and model and is
**not** part of `bun test`. It speaks the opencode-ai API, so on a machine
where `opencode` on PATH is the desktop runtime (which serves only the web
SPA), start a pinned opencode-ai host from the compatibility tooling instead:

```bash
HOST_GENERATION=v1 bun packages/opencode/tests/compatibility/install-hosts.ts
# Note the printed path of the V1 reference host, then serve with a known password:
OPENCODE_SERVER_PASSWORD=synthetic-local-host-password \
  "$OPENCODE_V1_1_19_2" serve --hostname 127.0.0.1 --port 41973 &
REVIEWER_LIVE_PASSWORD=synthetic-local-host-password \
  bun run packages/opencode/tests/live-harness.ts http://127.0.0.1:41973 --smoke
```

The harness reads the server password from `REVIEWER_LIVE_PASSWORD` and sends
it as Basic auth; when the variable is absent the client behaves exactly as
before. The smoke requires completed tool execution and matching audit
decisions; provider failures cannot count as successful denials. Set
`REVIEWER_LIVE_DIRECTORY` to run against a separate synthetic fixture directory.

After building, `bun packages/opencode/tests/live-host-regressions.ts` starts its own fresh
OpenCode server, a synthetic MCP tool, and a local deterministic provider. It
checks the actual provider tool list after host filtering and the regression
cases without paid inference. It complements the live model smoke above. It
resolves the V1 reference binary named in
`packages/opencode/tests/compatibility/host-contracts.json` (printed by the installer above),
with fallback to `opencode` on PATH, and authenticates with
`REVIEWER_LIVE_PASSWORD` (default `synthetic-local-host-password`), so no
manual serve is needed.

The dual-host matrix is in `packages/opencode/tests/compatibility`. Set the
pinned binary paths documented there, then run
`python -m pytest packages/opencode/tests/compatibility -q`. Each host
uses an isolated home, configuration, provider and audit file; no personal
OpenCode installation is changed. V1 and V2 have independent pytest modules.

Pass the matrix a direct OpenCode executable, not a profile launcher or wrapper
that exports its own `HOME`, `XDG_*`, or `OPENCODE_CONFIG*` values. Such a
launcher can intentionally replace the disposable environment created by the
harness, making an otherwise correct runtime appear incompatible. If
`opencode` on `PATH` is a wrapper, use its underlying runtime executable or the
path printed by `packages/opencode/tests/compatibility/install-hosts.ts`. This requirement is
specific to isolated testing: normal installations invoke the runtime
directly, while custom profile launchers remain valid deployment setups and
should receive a separate smoke test with their intended configuration.

To exercise the distributed artifact, build first and run
`PACKAGE_MANAGER=npm bun packages/opencode/tests/compatibility/install-package.ts`
(or `bun` as the manager). Set `PLUGIN_PACKAGE_PATH` to the returned `packagePath` before
running pytest. Both installation modes disable lifecycle scripts. CI runs
both managers against every pinned host, including real PTY rendering.
The separate weekly host advisory only reports registry drift and does not
change the supported-version contract.
