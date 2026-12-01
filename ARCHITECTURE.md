# Architecture

The permission reviewer is one review engine with one adapter per harness
(the coding-agent host that raises tool calls). The engine decides; the
adapters translate the host's requests into the engine's shapes, supply
context and a reviewer model, and translate the decision back.

```text
            ┌──────────────┐  ┌──────────────┐   ┌─────────────────────┐
  hosts     │ OpenCode V1  │  │ OpenCode V2  │   │ Antigravity (agy)   │
            └──────┬───────┘  └──────┬───────┘   └──────────┬──────────┘
                   │ permission.asked│ permission.evaluate  │ PreToolUse hook
            ┌──────▼─────────────────▼────────┐  ┌──────────▼──────────┐
  adapters  │ packages/opencode/src           │  │ packages/antigravity│
            │ (v1, v2, shared, TUI, CLI)      │  │ /src                │
            └────────────────┬────────────────┘  └──────────┬──────────┘
                             └──────────────┬───────────────┘
            ┌───────────────────────────────▼──────────────────────────┐
  engine    │ packages/core/src: core · config · policy · context ·    │
            │ evidence · system-one · decision / brake / escalation /  │
            │ audit                                                    │
            └──────────────────────────────────────────────────────────┘
```

## Engine

Harness-independent code in the private `@permission-reviewer/core` workspace
(`packages/core/src/`). It never imports OpenCode code or host UI packages
(see [Boundary rule](#boundary-rule)).

| Module                                                                                                                                   | Role                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `packages/core/src/core/review-engine.ts`                                                                                                | `evaluateReview`: emergency brake, declarative policy, evidence collection, model review, enforcement          |
| `packages/core/src/core/review-coordinator.ts`                                                                                           | `ReviewCoordinator`: lifecycle for hosts with a reply channel (ordering, supersede, limiter, UI status, audit) |
| `packages/core/src/core/review-attempt.ts`                                                                                               | One review attempt with its budget and cancellation                                                            |
| `packages/core/src/core/ports.ts`                                                                                                        | Ports a host implements: `ReviewHost`, `ReviewBackend`, `ContextReader`                                        |
| `packages/core/src/core/harness.ts`                                                                                                      | Harness profiles and shared/neutral config paths                                                               |
| `packages/core/src/core/contracts.ts`                                                                                                    | `HarnessID` and the normalized request shape                                                                   |
| `packages/core/src/config/loader.ts`                                                                                                     | Layered config and the project trust boundary                                                                  |
| `packages/core/src/policy/`                                                                                                              | Policy engine and the per-harness reviewer prompt (`harness-prompt.ts`)                                        |
| `packages/core/src/context/`, `packages/core/src/evidence/`                                                                              | Actor resolution, intent recovery, and read-only evidence providers                                            |
| `packages/core/src/system-one/`                                                                                                          | Direct System One reviewer backend (provider API, no host session)                                             |
| `packages/core/src/decision.ts`, `packages/core/src/emergency-brake.ts`, `packages/core/src/escalation.ts`, `packages/core/src/audit.ts` | Decision parsing and invariants, deterministic brake, escalation disposition, audit writer                     |

## Adapters

| Adapter     | Location                                                                             | Entry                                  | Lifecycle                                                          |
| ----------- | ------------------------------------------------------------------------------------ | -------------------------------------- | ------------------------------------------------------------------ |
| OpenCode V1 | `packages/opencode/src/opencode/v1-adapter.ts`, `packages/opencode/src/opencode/v1/` | `server()` plugin export               | Long-lived plugin; `ReviewCoordinator` over a `ReviewHost`         |
| OpenCode V2 | `packages/opencode/src/opencode/v2-adapter.ts`, `packages/opencode/src/opencode/v2/` | `setup()` plugin export                | Long-lived plugin; calls `evaluateReview` from its evaluation hook |
| Antigravity | `packages/antigravity/src/`                                                          | `packages/antigravity/src/cli.ts hook` | One process per tool call; calls `evaluateReview` directly         |

Host-side UI and CLI code (`packages/opencode/src/ui/`,
`packages/opencode/src/tui.tsx`, `packages/opencode/src/cli/`) belongs to the
OpenCode package as well.

## Ports

Defined in `packages/core/src/core/ports.ts`.

- **`ContextReader`**: host-neutral reads used to recover actor identity and
  user intent: `messages(sessionID, directory, limit)`, optional
  `intentMessages(...)` for literal user messages outside the operational
  window, and `session(sessionID, directory)`. OpenCode V1 and V2 read the
  host's session API; Antigravity reads agy's JSONL transcript and reports
  each conversation as a top-level session.
- **`ReviewBackend`**: reviewer model execution: `review(envelope, attempt)`,
  `owns(sessionID)` (sessions the backend created itself are never reviewed),
  and `waitForIdle()`. It is owned by the host because a chat reviewer runs in
  an isolated host session. Antigravity has no host session: a System One
  model is called directly, and any other model runs through the installed
  OpenCode CLI in an isolated, tool-free reviewer session
  (`packages/antigravity/src/opencode-reviewer.ts`).
- **`ReviewHost`**: everything `ReviewCoordinator` needs from a host with a
  reply channel: `harness`, `pluginVersion` (the adapter package version
  recorded in audits), `directory` / `worktree`, `replyToPermission`,
  `isAlreadyResolved` (a reply error that proves another source already
  answered), optional `publishUiStatus` and `writeAudit`, `contextReader()`,
  and `createReviewBackend()`. OpenCode V1 implements it
  (`packages/opencode/src/opencode/v1/review-host.ts`).

Hosts that return a decision synchronously (V2's evaluation hook, agy's
`PreToolUse` hook) do not need a coordinator. They call `evaluateReview` with
`ReviewEnginePorts` (`packages/core/src/core/review-engine.ts`): `collect` (build the
evidence envelope), `review` (run the model), `active` (is the attempt still
live), `auxiliarySession` (is this session the reviewer's own), `observe`, and
the optional `harness` profile.

## Harness profile

`HarnessProfile` (`packages/core/src/core/harness.ts`) is a frozen description of a harness:

| Field               | OpenCode V1 / V2                                            | Antigravity                                      |
| ------------------- | ----------------------------------------------------------- | ------------------------------------------------ |
| `id`                | `v1` / `v2` (persisted as audit `hostGeneration`)           | `antigravity`                                    |
| `family`            | `opencode` (key of the `harnesses.<family>` config section) | `antigravity`                                    |
| `displayName`       | `OpenCode`                                                  | `Antigravity`                                    |
| `cliName`           | `opencode-permission-reviewer`                              | `antigravity-permission-reviewer`                |
| `globalConfigPath`  | `~/.config/opencode/permission-reviewer.jsonc`              | `~/.gemini/config/permission-reviewer.jsonc`     |
| `projectConfigPath` | `<dir>/.opencode/permission-reviewer.jsonc`                 | `<dir>/.agents/permission-reviewer.jsonc`        |
| `defaultAuditPath`  | `~/.local/share/opencode/permission-reviewer-audit.jsonl`   | `~/.local/share/permission-reviewer/audit.jsonl` |

The engine reads names and paths from the profile instead of hardcoding
OpenCode: the config loader picks the harness files and `harnesses.<family>`
sections, user guidance names the harness CLI (for example in the verified
SSH script hint), the audit writer uses the default path, and
`reviewerSystemPrompt()` swaps only the host name in the deny rule. For
OpenCode the prompt is byte-for-byte `REVIEWER_SYSTEM_PROMPT`.

The shared config (`~/.config/permission-reviewer/config.jsonc`) and the
neutral project config (`<dir>/.permission-reviewer.jsonc`) are not part of a
profile; every harness reads them. The layering is documented in the
[README](./README.md#shared-configuration-across-harnesses).

## Review flow per harness

### OpenCode V1

```text
permission.asked event
  → v1 adapter normalizes the request
  → ReviewCoordinator (ReviewHost = V1)
      → evaluateReview
          emergency brake → policy → collect evidence (ContextReader)
          → ReviewBackend (isolated child session, or System One)
          → invariants + escalation disposition
      → replyToPermission: once | reject | none (human decides)
      → UI status (TUI events) + audit record
```

### OpenCode V2

```text
permission.evaluate hook (request still "ask")
  → v2 permission codec normalizes the action
  → evaluateReview (harness = OPENCODE_V2)
      → ... same engine steps, V2 ContextReader and reviewer backend
  → recheck the captured action
  → return allow | deny | ask, publish status over RPC, write audit
```

### Antigravity

```text
agy PreToolUse  ──stdin JSON──▶  cli.ts hook (one process)
  → parse and bound the payload (hook-payload.ts)
  → read-only passthrough tools answer `allow` here and skip the rest
     (tool-coverage.ts)
  → load config (Antigravity profile)
  → normalize the tool call into a PermissionRequest (permission-codec.ts)
  → evaluateReview (harness = ANTIGRAVITY)
      → ... same engine steps, transcript ContextReader, System One or
        OpenCode CLI reviewer backend
  → approval invariants (intact config, complete action evidence)
  → encode: allow → auto_approve, deny → deny, escalate → force_ask
  → audit record
  ──stdout JSON──▶ agy
```

A watchdog answers `deny` before agy's hook timeout, and every failure path
takes the failure-safe route, so no error produces `auto_approve`.

## Workspaces

The repository is a Bun workspace (`"workspaces": ["packages/*"]` in the
private root `package.json`):

| Package                | Name                              | Published                 |
| ---------------------- | --------------------------------- | ------------------------- |
| `packages/core`        | `@permission-reviewer/core`       | Never (`private: true`)   |
| `packages/opencode`    | `opencode-permission-reviewer`    | Yes, on npm               |
| `packages/antigravity` | `antigravity-permission-reviewer` | Not yet (`private: true`) |

- **Engine imports.** Adapters reach the engine only through the workspace
  specifier `@permission-reviewer/core/<path>.ts`, which maps to
  `packages/core/src/<path>.ts`. The root declares the engine as a
  `workspace:*` dev dependency so it resolves from every package and test.
- **Bundled, not depended on.** Each adapter's `tsup.config.ts` inlines
  `@permission-reviewer/core` (`noExternal`), so the engine ships inside
  `dist/` of each adapter. No package manifest declares the engine or a
  `workspace:` range; instead every adapter repeats the engine's runtime
  `dependencies` with the same pin.
- **Raw TSX TUI.** The OpenCode TUI is not bundled: it ships as raw TSX in
  `packages/opencode/dist/tui/` so the host compiles it with its own
  Solid/OpenTUI pipeline. `packages/opencode/scripts/copy-tui.ts` copies the
  TUI graph (including the engine modules it needs) and rewrites every
  `@permission-reviewer/core/...` specifier to a relative path; the build fails
  if a workspace specifier survives or a copied import is missing.
- **Root documents.** The OpenCode package's `README.md`, `CHANGELOG.md`, and
  `MIGRATION.md`, and the shared `LICENSE`, `NOTICE`, and `SECURITY.md`, live
  at the root. Each adapter's build copies the ones it ships into its package
  directory (`scripts/stage-package-files.ts`); the copies are gitignored.
  `packages/antigravity/README.md` is that package's own README.

Two root tests guard the layout:

- `tests/workspace-manifests.test.ts`: the root is private with
  `workspaces: ["packages/*"]`; the engine is private; every adapter declares
  the engine's runtime dependencies with identical versions; a dependency
  shared by several packages has one pin everywhere; no package manifest names
  `@permission-reviewer/*` or uses a `workspace:` range; and the Antigravity
  package depends on nothing from `@opencode*`, `@opentui*`, or `solid-js`.
- `tests/core-boundary.test.ts`: the import rules below.

## Boundary rule

`tests/core-boundary.test.ts` keeps the engine harness-independent by scanning
the import specifiers of every source file:

- **Engine** (`packages/core/src/`): no `@opencode*/…`, `@opentui/…`, or
  `solid-js` package, no adapter package (`opencode-permission-reviewer`,
  `antigravity-permission-reviewer`, `@permission-reviewer/…`), and no relative
  import that resolves outside `packages/core/src/` (so not even
  `../../package.json`).
- **OpenCode adapter** (`packages/opencode/src/`): relative imports stay inside
  `packages/opencode/`; the engine is reached only through
  `@permission-reviewer/core/…`; it never names the Antigravity package.
- **Antigravity adapter** (`packages/antigravity/src/`): the same rules, plus
  no `@opencode*`, `@opentui`, or `solid-js` import, and nothing reachable from
  its sources (through relative or workspace imports) may leave
  `packages/antigravity/` or `packages/core/src/`.

It also checks that `@permission-reviewer/core/config/loader.ts` and the real
path load the same module instance. Shared logic belongs in the engine; an
adapter never reaches into another adapter.

## Adding a harness

1. **Identity.** Add the ID to `HarnessID`
   (`packages/core/src/core/contracts.ts`). If the harness needs its own config
   section, add its family to `HarnessFamily` and `HARNESS_FAMILIES`.
2. **Profile.** Add a frozen `HarnessProfile` in
   `packages/core/src/core/harness.ts` with its CLI name and config/audit
   paths, and register it in the lookup table.
3. **Package.** Create `packages/<harness>/` with its own `package.json`
   (`private: true` until it is published), `tsconfig.json`, `bunfig.toml`
   (preloading `../core/tests/setup/isolate-global-config.ts`), and a
   `tsup.config.ts` that inlines `@permission-reviewer/core` via
   `noExternal`. Declare every runtime dependency of the engine with the pin
   used in `packages/core/package.json`, and never declare
   `@permission-reviewer/core` itself. Add the package to the
   `adapters` list in `tests/workspace-manifests.test.ts` and give it a block
   in `tests/core-boundary.test.ts`, and add its build to the root `build`
   script.
4. **Adapter** in `packages/<harness>/src/`, importing the engine only as
   `@permission-reviewer/core/<path>.ts`:
   - parse and bound the host input; treat every field as untrusted;
   - normalize the host action into the `PermissionRequest` shapes the engine
     already understands (`bash`, `edit`, `task`, …), marking missing material
     arguments as incomplete evidence, and never passing unknown tools
     through unreviewed;
   - implement a `ContextReader` over whatever context the host exposes;
   - choose a reviewer backend that fits the host's lifecycle;
   - load config with `loadResolvedConfig(..., profile)` and call
     `evaluateReview` (or build a `ReviewHost` for `ReviewCoordinator` if the
     host has an asynchronous reply channel), passing the profile as
     `harness`;
   - encode the result into the host's decision format so that only an engine
     `allow` can approve, and every failure (input, config, backend, deadline)
     takes the failure-safe route;
   - write audit records with the harness ID as `hostGeneration`.
5. **Tests** (in `packages/<harness>/tests/`, engine tests in
   `packages/core/tests/`).
   - Profile names, paths, and section isolation in
     `packages/core/tests/harness-config.test.ts` (each harness reads only its own section
     and project file; project layers cannot relax trusted settings).
   - Payload parsing and action normalization, including oversized,
     malformed, and unknown-tool inputs.
   - Decision encoding and fail-closed paths: invalid input, degraded config,
     reviewer failure, and timeout never approve.
   - Context reading, including untrusted or unavailable context.
   - A build smoke test like `packages/antigravity/tests/build-smoke.test.ts`:
     the bundle carries no workspace or host-package specifier.
   - The root `tests/core-boundary.test.ts` and
     `tests/workspace-manifests.test.ts` must pass.
6. **Documentation.** Add the harness to the README harness table and the
   config layer table, and record user-visible changes in `CHANGELOG.md`.
