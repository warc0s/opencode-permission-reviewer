# Architecture

The permission reviewer is one review engine with one adapter per harness
(the coding-agent host that raises tool calls). The engine decides; the
adapters translate the host's requests into the engine's shapes, supply
context and a reviewer model, and translate the decision back.

```text
            ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐
  hosts     │ OpenCode V1  │  │ OpenCode V2  │  │ Antigravity (agy)│
            └──────┬───────┘  └──────┬───────┘  └────────┬─────────┘
                   │ permission.asked │ permission.evaluate│ PreToolUse hook
            ┌──────▼───────┐  ┌──────▼───────┐  ┌────────▼─────────┐
  adapters  │ src/opencode │  │ src/opencode │  │ src/antigravity  │
            │ (v1, shared) │  │ (v2, shared) │  │                  │
            └──────┬───────┘  └──────┬───────┘  └────────┬─────────┘
                   └─────────────────┼───────────────────┘
            ┌────────────────────────▼─────────────────────────────┐
  engine    │ src/core · src/config · src/policy · src/context ·    │
            │ src/evidence · src/system-one · decision / brake /    │
            │ escalation / audit                                    │
            └──────────────────────────────────────────────────────┘
```

## Engine

Harness-independent code. It never imports OpenCode code or host UI packages
(see [Boundary rule](#boundary-rule)).

| Module                                                                           | Role                                                                                                           |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `src/core/review-engine.ts`                                                      | `evaluateReview`: emergency brake, declarative policy, evidence collection, model review, enforcement          |
| `src/core/review-coordinator.ts`                                                 | `ReviewCoordinator`: lifecycle for hosts with a reply channel (ordering, supersede, limiter, UI status, audit) |
| `src/core/review-attempt.ts`                                                     | One review attempt with its budget and cancellation                                                            |
| `src/core/ports.ts`                                                              | Ports a host implements: `ReviewHost`, `ReviewBackend`, `ContextReader`                                        |
| `src/core/harness.ts`                                                            | Harness profiles and shared/neutral config paths                                                               |
| `src/core/contracts.ts`                                                          | `HarnessID` and the normalized request shape                                                                   |
| `src/config/loader.ts`                                                           | Layered config and the project trust boundary                                                                  |
| `src/policy/`                                                                    | Policy engine and the per-harness reviewer prompt (`harness-prompt.ts`)                                        |
| `src/context/`, `src/evidence/`                                                  | Actor resolution, intent recovery, and read-only evidence providers                                            |
| `src/system-one/`                                                                | Direct System One reviewer backend (provider API, no host session)                                             |
| `src/decision.ts`, `src/emergency-brake.ts`, `src/escalation.ts`, `src/audit.ts` | Decision parsing and invariants, deterministic brake, escalation disposition, audit writer                     |

## Adapters

| Adapter     | Location                                         | Entry                         | Lifecycle                                                          |
| ----------- | ------------------------------------------------ | ----------------------------- | ------------------------------------------------------------------ |
| OpenCode V1 | `src/opencode/v1-adapter.ts`, `src/opencode/v1/` | `server()` plugin export      | Long-lived plugin; `ReviewCoordinator` over a `ReviewHost`         |
| OpenCode V2 | `src/opencode/v2-adapter.ts`, `src/opencode/v2/` | `setup()` plugin export       | Long-lived plugin; calls `evaluateReview` from its evaluation hook |
| Antigravity | `src/antigravity/`                               | `src/antigravity/cli.ts hook` | One process per tool call; calls `evaluateReview` directly         |

Host-side UI and CLI code (`src/ui/`, `src/tui.tsx`, `src/cli/`) belongs to
the OpenCode side as well.

## Ports

Defined in `src/core/ports.ts`.

- **`ContextReader`**: host-neutral reads used to recover actor identity and
  user intent: `messages(sessionID, directory, limit)`, optional
  `intentMessages(...)` for literal user messages outside the operational
  window, and `session(sessionID, directory)`. OpenCode V1 and V2 read the
  host's session API; Antigravity reads agy's JSONL transcript and reports
  each conversation as a top-level session.
- **`ReviewBackend`**: reviewer model execution: `review(envelope, attempt)`,
  `owns(sessionID)` (sessions the backend created itself are never reviewed),
  and `waitForIdle()`. It is owned by the host because a chat reviewer runs in
  an isolated host session. Antigravity has no host session and uses the
  System One backend directly.
- **`ReviewHost`**: everything `ReviewCoordinator` needs from a host with a
  reply channel: `harness`, `directory` / `worktree`, `replyToPermission`,
  `isAlreadyResolved` (a reply error that proves another source already
  answered), optional `publishUiStatus` and `writeAudit`, `contextReader()`,
  and `createReviewBackend()`. OpenCode V1 implements it
  (`src/opencode/v1/review-host.ts`).

Hosts that return a decision synchronously (V2's evaluation hook, agy's
`PreToolUse` hook) do not need a coordinator. They call `evaluateReview` with
`ReviewEnginePorts` (`src/core/review-engine.ts`): `collect` (build the
evidence envelope), `review` (run the model), `active` (is the attempt still
live), `auxiliarySession` (is this session the reviewer's own), `observe`, and
the optional `harness` profile.

## Harness profile

`HarnessProfile` (`src/core/harness.ts`) is a frozen description of a harness:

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
  → load config (Antigravity profile)
  → normalize the tool call into a PermissionRequest (permission-codec.ts)
  → evaluateReview (harness = ANTIGRAVITY)
      → ... same engine steps, transcript ContextReader, System One backend
  → approval invariants (intact config, complete action evidence)
  → encode: allow → auto_approve, deny → deny, escalate → force_ask
  → audit record
  ──stdout JSON──▶ agy
```

A watchdog answers `deny` before agy's hook timeout, and every failure path
takes the failure-safe route, so no error produces `auto_approve`.

## Boundary rule

`tests/core-boundary.test.ts` keeps the engine harness-independent. It scans
every source file under `src/` and fails if a file outside the OpenCode host
side imports:

- anything under `src/opencode/`, or
- a package matching `@opencode*/…`, `@opentui/…`, or `solid-js`.

The host side is `src/opencode/`, `src/cli/`, `src/ui/`, and the top-level
`src/index.ts`, `src/tui.tsx`, and `src/runtime.ts`. Every other file,
including `src/antigravity/`, counts as engine for this rule. An adapter for
another harness may import the engine, but it may not reach into the OpenCode
adapter; shared logic belongs in the engine.

## Adding a harness

1. **Identity.** Add the ID to `HarnessID` (`src/core/contracts.ts`). If the
   harness needs its own config section, add its family to `HarnessFamily` and
   `HARNESS_FAMILIES`.
2. **Profile.** Add a frozen `HarnessProfile` in `src/core/harness.ts` with
   its CLI name and config/audit paths, and register it in the lookup table.
3. **Adapter** in its own `src/<harness>/` directory:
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
4. **Tests.**
   - Profile names, paths, and section isolation in
     `tests/harness-config.test.ts` (each harness reads only its own section
     and project file; project layers cannot relax trusted settings).
   - Payload parsing and action normalization, including oversized,
     malformed, and unknown-tool inputs.
   - Decision encoding and fail-closed paths: invalid input, degraded config,
     reviewer failure, and timeout never approve.
   - Context reading, including untrusted or unavailable context.
   - `tests/core-boundary.test.ts` must keep passing without changes.
5. **Documentation.** Add the harness to the README harness table and the
   config layer table, and record user-visible changes in `CHANGELOG.md`.
