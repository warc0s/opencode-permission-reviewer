# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `reviewScope: "always"` (OpenCode V2) also reviews actions that OpenCode already
  allows, reads aside, so answering "Allow always" no longer ends the reviews. An
  approval stays silent, a denial blocks the action, and an escalation asks you.
  The default, `"ask"`, keeps the current behavior. Only the global config can set
  it, and `doctor` shows it.
- `policyRules` conditions accept `action` and `resource` patterns, so a rule can
  deny edits to `infra/prod/**` or always ask about `.github/**` without a model
  call. Paths match through links, `..`, and the destination of a moved file.
- Audit records include `hostEffect`, what OpenCode had decided before the review,
  so a report can tell the actions that only `reviewScope: "always"` covered.

### Fixed

- V2 reviews with a `claude-agent` model receive the reviewer's safety
  instructions. That provider builds its prompt from the session's agent, so it
  reviewed with the user's default agent prompt instead.

## [2.6.1] - 2026-12-17

### Added

- `systemOneProvider.modelIDs` scopes the generic System One endpoint to listed
  model IDs, so a chat model from the same provider stays usable as
  `escalationReviewer` (#164, #165, thanks @amrali). `doctor` shows the list.

### Fixed

- Shell-classified actions whose exact input is a code payload
  (`{ code, language }`) are reviewed instead of always escalating as
  truncated. Shell code, under any shell's name, is reviewed as its command;
  code in another known language meets the same checks as the inline-code
  command that would run it (`python3 -c`, `node -e`, ...), and a path to the
  global OpenCode configuration that such code joins at run time escalates.
  Code in an unknown language, code beside a different `command`, and code past
  the static analysis limits still escalate (#166, #167, thanks @amrali).
  `explain` analyzes such code as the command the review checks.
- Automatic approval is blocked when secret redaction hides part of the pending
  action from the reviewer: a private key cut off before its end marker, key
  markers around text that is not a key, or a header in a field name.
- A private-key header with no key after it, as in a secret-scanning `grep`, is
  redacted alone: the reviewer now sees the rest of the command instead of
  nothing after the header.

## [2.6.0] - 2026-12-16

### Added

- Generic System One reviewer endpoints (#158, #159, thanks @amrali). Set
  `systemOneProvider: { providerID }` to use any OpenCode provider that speaks
  the typed System One API, self-hosted servers included. The base URL and API
  key come from the trusted OpenCode provider config, or from the optional
  `baseURL` and `apiKeyEnv`; a repository's own OpenCode config can never
  redirect the reviewer. `allowInsecureHTTP: true` opts in to plain HTTP on a
  trusted non-loopback host.
- `systemOneSupportingConfidenceThreshold`, `systemOneScopeAlignmentThreshold`,
  and `systemOneIncompleteEvidenceConfidenceThreshold` tune the deterministic
  System One allow gates. The defaults keep the previous behavior, and project
  config can only raise them.
- New Liquid `d*` and Baseten `decision-models/baseten-*` releases are recognized
  as System One models without a plugin update.
- The generic System One provider accepts an answer that appends the release date
  to the configured model name, as OpenRouter does.

### Security

- Requests that can change the global OpenCode configuration (`~/.config/opencode`
  or `$XDG_CONFIG_HOME/opencode`) always go to the user, or are denied with
  `escalationMode: "deny"`. Before, a reviewer approval was enough for an agent to
  edit the reviewer's own rules, which took effect at the next start.
- Git evidence no longer looks inside submodules. Their own configuration can set
  a conversion filter, which ran while the request was still under review.
- Secrets in quoted strings of scripts, SSH commands, and tool input
  (`token = "..."`) are redacted from the reviewer evidence. Quotes were escaped
  before the redaction rules ran, so some passed.
- Text after an escaped quote in `$'...'` is analyzed. It was taken as part of the
  string, which hid the rest of the command from every static check.
- The emergency brake and the capability facts see the command after `if`,
  `while`, `until`, `coproc`, and `function`.
- On OpenCode V2, the isolated reviewer location moved from the system temporary
  directory to a private directory under `~/.local/share/opencode/`. OpenCode
  also applies config found in parent directories, so a file planted in `/tmp` by
  another local process could load plugins or provider settings into it.

### Changed

- A relative write counts where the command runs. After `cd /etc`, or with
  `git -C`, it is an external write and no longer a workspace one, and an
  uncertain directory reports both. Policy rules on `workspaceWrite` and
  `externalWrite` can match differently.
- `eval`, `source`, files run by path, `npx`, `uvx`, `uv run`, and similar runners
  are reported as code execution. `sudo` and `nohup` are seen behind other
  wrappers, and `pip3.12` or `pytest-3` like their unversioned names.
- `explain` reads the stated `workdir` and shows when a request would go to the
  user because it changes the global configuration.
- The effective policy hash in audit records and `doctor` now covers the System
  One thresholds, so it differs from the one earlier versions report.
- `doctor` lists the reasons when an invalid trusted config disables automatic
  approval.
- Bumped `@opencode/client` to 2.5.1.
- Verified with OpenCode V2 2.5.1, the current `latest`; V1 stays on 1.19.6.

### Fixed

- Local scripts, Git state, and files piped over SSH are looked up in the shell
  tool's `workdir` instead of the session directory. A valid `cat file | ssh`
  with a `workdir` is no longer denied because the file seems missing, and
  relative writes are classified from that directory (#156, thanks @gragollier).
  OpenCode V1 does not send the `workdir` with the request, so it is read from the
  tool call.
- Versioned interpreter names such as `python3.12`, `node22`, or `ruby3.2` get
  the same script inspection and code-execution classification as their
  unversioned names (#157, thanks @gragollier).
- The emergency brake no longer rejects a request that authenticates with a key in
  a header, such as `curl -H "X-API-Key: $API_KEY" ...`, or a URL that mentions an
  API key. The reviewer decides; sending credentials in the request body or from a
  file is still rejected.
- `cat file | ssh` is not denied as missing when an earlier command creates the
  file, and a group, a second input, or a `~` path is no longer reported as the
  wrong file.
- The working directory is followed through `pushd`, `cd x || exit`, conditionals,
  groups, functions, and line breaks after `&&`.
- The script that an interpreter runs is found after options that take a value
  (`bash -o pipefail`, `python -W ignore`, `node --title x`). Before, the value or
  no file could be attached. Preloaded and `node --test` files are included.
- Scripts that do not fit the evidence limit are marked as truncated, and the ones
  after them are no longer dropped.
- `npm run x --prefix dir`, `-w`, `pnpm -r`, and `--dir` no longer show the script
  of the wrong package.
- Git evidence covers `reset`, `clean`, `switch`, and `restore` or `checkout` paths
  without `--`, and lists push destinations before long file lists.

## [2.5.5] - 2026-12-03

### Changed

- Bumped `@opencode/client` to 2.4.4.
- Verified with OpenCode V2 2.4.4, the current `latest`; V1 stays on 1.19.6.

## [2.5.4] - 2026-11-24

### Changed

- Bumped `@opencode/client` to 2.4.1.
- Verified with OpenCode V1 1.19.6 and V2 2.4.1, the current `latest` of each
  generation, so the daily host advisory is green again.

## [2.5.3] - 2026-11-16

### Changed

- Bumped `@opencode/client` to 2.2.6 and `semver` to 7.8.6.
- Verified with OpenCode V2 2.2.6; 2.3.0 also passes the real-host suite.
- Answers to agent ask dialogs now reach the reviewer with a full UTC
  timestamp instead of the time of day only, so answers from different days
  in a long session are no longer ambiguous.

### Fixed

- OpenCode V2 hosts that register their local service on the wildcard address
  (`http://0.0.0.0:<port>` or `http://[::]:<port>`) are reached through the
  matching loopback address instead of failing every review into manual
  approval. Explicit host URLs keep the strict loopback-or-HTTPS check, and the
  authentication, live-process and identity checks are unchanged (#126).
- The V1 entrypoint now refuses to load on a host that reports an OpenCode V2
  version, with a message pointing at the V2 configuration. Its reviewer
  isolation does not load on V2, so every review would otherwise fail closed
  without a visible cause (#127).

## [2.5.2] - 2026-11-04

### Changed

- Bumped `@opencode/client` to 2.2.5.
- Verified with OpenCode V2 2.2.5.

## [2.5.1] - 2026-11-02

### Security

- Bumped `@opentui/core` and `@opentui/solid` to 0.8.1 and `solid-js` to
  1.9.18. A consumer install now gets `seroval` 1.6.12, past
  GHSA-97r2-qh9m-474h, GHSA-wp97-x4hv-qvhp, GHSA-7rv5-mrxv-xcr9,
  GHSA-p6vx-979v-rg4c and GHSA-jp82-f5mq-hwhp, and `@babel/core` 7.29.7, past
  GHSA-4x5r-pxfx-6jf8. The consumer `npm audit` gate no longer admits any
  residual advisory.

### Fixed

- Commands that usually only read are no longer labeled read-only when they
  write or run something. `sort` now recognizes `-o` inside a short-option
  cluster (`sort -uo FILE`), attached (`-nruoFILE`), and as an abbreviated
  long option (`--out=FILE`), and `--compress-program` as code execution.
  `uniq` and `xxd` now report their second operand as a write, `tree` reports
  `-o FILE` and `-R`, and `yq` reports `-i` inside a cluster (`-iP`) and
  `--inplace=true`. Before, enforced policy rules on writes or code execution
  did not match these forms, and the reviewer was told the command was
  read-only.
- On OpenCode V2, the TUI's fallback theme is a fresh copy on every call, so a
  caller that mutates the returned theme no longer changes it for later
  renders.

### Changed

- The minimum Bun is now 1.3.14 (`engines.bun`), the floor declared by
  `@opentui/core` 0.8. Every supported OpenCode host already embeds Bun 1.3.14
  or later, so plugin installs inside OpenCode are unaffected. CI now runs
  1.3.14 and 1.4.4.
- Verified with OpenCode V1 1.19.5.

## [2.5.0] - 2026-10-27

### Added

- Liquid AI `liquid-ai/d1` and `liquid-ai/d1-ultra` as System One reviewer
  models, with the key read from `LIQUID_API_KEY`. A key that is not shaped
  like a Liquid AI key (`liquid_` prefix) is never sent; the review follows the
  failure settings instead. Liquid keys are also redacted from reviewer evidence
  (#94, thanks @giannisCKS). On the synthetic benchmark, `liquid-ai/d1-ultra` is
  recommended and `liquid-ai/d1` is not; see the README for its settings.
- Baseten's mammoth-1 and elephant-1 decision models as System One reviewer
  models (`baseten/decision-models/baseten-mammoth-27b-latest` and
  `baseten/decision-models/baseten-elephant-9b-latest`), with the key read from
  `BASETEN_API_KEY`.
- The README's TypeSafe AI route now names `typesafe-ai/jev-1.14.0`, the release
  evaluated on the synthetic benchmark.

### Fixed

- OpenCode session IDs in reviewer evidence (intent, actor, and lineage) are no
  longer masked as credentials, so the reviewer can tell which session each
  piece of intent came from. Other values assigned to session keys are still
  redacted.
- On OpenCode V2, package script evidence starts from the shell command's
  `workdir`, resolving relative paths against the session directory, instead of
  always using the session directory. The `workdir` is followed to its real
  path, as package managers do, and one that is not an existing directory marks
  the scripts as unresolved rather than reporting another manifest. Reads stay
  within the approved evidence roots.

### Changed

- Bumped the `@opencode/client` runtime dependency to 2.1.4.
- Bumped the `zod` runtime dependency to 4.6.7.
- Verified with OpenCode V1 1.19.4 and V2 2.1.3.

## [2.4.3] - 2026-10-14

### Fixed

- On OpenCode V2, run reviews with the model's own default when the reviewer
  model does not offer the built-in `medium` variant. Models without variants,
  such as `opencode-go/mimo-v2.6-flash`, previously made every review fail
  closed. An explicitly configured variant the model lacks still fails closed,
  and the reason now lists the variants the model offers.

### Changed

- Bumped the `@opencode/client` runtime dependency to 2.0.28, which moves
  `effect` from 4.0.0-rc.112 to the stable 4.0.1.
- Verified with OpenCode V1 1.19.0 and V2 2.0.28.
- Documented that free OpenCode Zen models cannot act as the reviewer: Zen
  rejects the sessions the plugin creates, so every review falls back to a
  manual prompt.

## [2.4.2] - 2026-10-10

### Fixed

- Keep MCP servers out of the OpenCode V1 reviewer location when plugins from
  config sources applied after it (`OPENCODE_CONFIG_CONTENT`,
  `OPENCODE_CONFIG_DIR`, the global plugin directory) add them from their config
  hooks. Those servers previously started inside the reviewer location and made
  every review fail closed.

## [2.4.1] - 2026-10-09

### Fixed

- Keep MCP servers that other plugins add from code, such as
  `@upstash/context7-opencode`, out of the OpenCode V2 reviewer Location. They
  previously made every review fail closed. (#74, thanks @cris005)

### Changed

- Bumped the `@opencode/client` runtime dependency to 2.0.26.

### Security

- Documented a residual advisory in the installed dependency tree: `npm audit`
  reports GHSA-p6vx-979v-rg4c and GHSA-jp82-f5mq-hwhp in `seroval`, reached
  through `solid-js@1.9.12`, which `@opentui/solid` pins exactly. `seroval` is
  only imported by the SSR renderer `solid-js/web`, which this package never
  loads, so the vulnerable code is not reachable. See the README for details.

## [2.4.0] - 2026-10-02

### Added

- Git remote evidence for network subcommands: `git push`, `fetch`, `pull`,
  `ls-remote`, and `git remote` now report each remote operand as a configured
  remote (with the push/fetch URLs it resolves to, credential userinfo
  redacted), a literal URL, or unmatched, plus the default remote an
  operand-less command would contact. The reviewer judges the destination
  from this evidence instead of treating an unresolved alias as unknown.

- Recognize `deno` and `tsx` as local script interpreters, attaching the
  executed file as evidence for direct invocations (`deno <file>`,
  `tsx <file>`), `deno run/serve/watch`, and `tsx watch` file targets. Deno
  tasks, package specifiers (`jsr:`/`npm:`/URLs), manifest scripts, and
  ambiguous option forms gather no evidence rather than risk attaching the
  wrong file. Node-family value flags (`--test-reporter-destination` and
  siblings) are skipped for `node` and `tsx` for the same reason.
- Inspect manifest definitions and bounded local script chains for Bun, npm,
  pnpm, and Yarn script invocations. Referenced local code and conditional
  lifecycle hooks are included as evidence without executing package code or
  assuming the invocation needs network access.

### Changed

- Verify compatibility with OpenCode V1 1.18.34 and V2 2.0.21.
- No lifecycle scripts ship with the package: the `prepare` build hook is
  gone, so installs execute nothing from this repository. The npm registry is
  the supported install source (Git/local installs yield a package without
  `dist/`); build from source explicitly with `bun install && bun run build`.

### Fixed

- Attach local script evidence only for the executed interpreter, preserve
  leading-dash file names after `--`, and inspect equally named scripts in
  different working directories separately. Remote commands and interpreter
  mentions no longer attach unrelated local code.
- Resolve Git repository evidence only for a local Git executable; remote
  commands and command mentions no longer inherit the local repository's state
  or configured destinations.
- Prevent OpenCode V1's isolated reviewer location from starting another copy
  of globally configured MCP servers. Its local bootstrap excludes MCP, and
  reviews fail closed if the host reports servers or an invalid inventory.
  Isolation files are replaced atomically and reject links and special files.
  Thanks @jg33 for the fix ([#62](https://github.com/warc0s/opencode-permission-reviewer/pull/62)).
- Preserve reviewer cancellation and timeout errors across garbage collection,
  including waits admitted after a review has already ended.
- Normalize shell redirections before resolving executables, including glued,
  leading, file-descriptor, clobber, and command-string forms. Redirections can
  no longer hide root destruction, credential reads, network clients, or
  external write targets; heredoc payload text is no longer treated as an
  executed command.
- Classify `git add`, remote/config/ref mutations, fetch/pull, `dd of=...`,
  attached `sort -o...`, and writes inside worktrees under temporary roots with
  their actual mutation, network, and path effects.
- Treat V1 inline plugin options as unknown-origin input, matching V2, and keep
  reviewer selection, policy, resource limits, and debug logging under trusted
  global configuration.
- Redact URL userinfo even when a credential occupies only the username slot,
  and block GitHub config and token-shaped content from file enrichment.
- Refuse symlinked config files in `init`; planning, backups, and updates now
  hold a no-follow regular-file descriptor through their operation. Config
  parsing and change detection use the same file snapshot.
- Recognize shell `-c` flag clusters, options after `-c`, `exec`, clustered SSH
  flags, and value-taking wrapper options so they cannot hide destructive
  commands from the emergency brake. Direct `cp` and `install` overwrites of
  block devices are also rejected.
- Preserve file mutation effects for target-directory options, optional
  option values, rename operands, implicit link destinations, and rsync
  source removal.
- Keep relative `cd` targets unresolved when the preceding working directory
  is ambiguous, instead of throwing or assuming the initial directory.
- Resolve attached and trailing Git push `--repo` overrides, and redact URL
  passwords before bounding evidence, including unavailable Git snapshots.
- Withhold Git snapshots when a successful status process returns incomplete
  output, preserving the planned action without inventing repository state.
- Include the executed file as local script evidence for `bun run <file>`
  commands; package manifest scripts (`bun run check`) and bun option values
  are not mistaken for the run target.
- Emergency brake: peel `systemd-run`, `strace`, `ltrace`, and `script -c`
  wrappers (including clustered value-taking options such as `sudo -nu root`
  and `env -iS`), treat a live root glob (`rm -rf /*`) as root destruction,
  and reject shell redirections onto real block devices (`> /dev/sda`,
  glued `2>/dev/sda`, `tee /dev/sda`) in direct and command-string forms.
- Audit records always land in a mode `0600` file: a pre-existing audit path
  with looser permissions is tightened before receiving new records instead of
  being extended as-is.
- Recover literal user intent after long operational histories, compaction,
  and host restarts, while keeping synthetic control messages and inherited
  fork messages out of direct authorization evidence.

## [2.3.1] - 2026-09-28

### Fixed

- Prevent OpenCode V2 permission reviews from starting additional configured
  MCP processes for each review. Reviews now share an isolated Location without
  MCP servers while keeping their sessions independent.
- Retry reviewer Location setup after a transient failure and clean up reviewer
  hooks registered after a Location reload.

## [2.3.0] - 2026-09-24

### Added

- Add Jev as a reviewer model choice through OpenCode Zen, TypeSafe AI, or the
  Command Code Provider API. Use Jev alone, or configure a second LLM such as
  Luna for difficult decisions. See the [Jev setup
  guide](./README.md#jev-system-one-reviewer).

### Changed

- Default to GPT-6 Luna at medium effort and share trusted V1 reviewer settings
  between the server and TUI.
- Verify compatibility with OpenCode V2 2.0.15.

## [2.2.1] - 2026-09-22

### Changed

- Verify compatibility with OpenCode V1 1.18.32 and V2 2.0.14, update the
  matching SDK and client packages, update Zod, and refresh the documented
  support matrix.

## [2.2.0] - 2026-09-20

### Changed

- Add a compatibility layer for every stable OpenCode V2 release from 2.0.3
  through 2.0.11. Service connection no longer depends on changing discovery
  endpoints, and the supported host range now covers `>=2.0.3 <3`. Bumped
  `@opencode/client` to 2.0.11; newer V2 releases remain best-effort until
  exercised by the compatibility suite.
- Negotiate the V2 session wait route by response, use a unique ID for each
  isolated reviewer plugin, dispose host registrations on unload, and load TUI
  snapshots without waiting for an unrelated host event.

### Added

- Add a deterministic `credentialRead` capability signal: known file readers
  (`cat`, `head`, `tail`, `less`, `more`, `grep`, `rg`, `sed`, `awk`,
  `base64`, `xxd`, `od`, `strings`, `source`, `.`) with a literal credential
  path operand, or any command with a literal credential path as an input
  (`<`) redirect target, report `credentialRead: true` (otherwise
  `"unknown"`, never `false`). Example and public-key suffixes (`.example`,
  `.sample`, `.template`, `.dist`, `.pub`) never match.
- Add a `credentialRead` policy condition key (positive-only, AND-composable
  with `networkObserved` and the other keys). No built-in rule uses it; the
  default rule set is unchanged.
- Record a flattened `credentialRead: true` field in the audit capability
  snapshot (present only when true). Audit `schemaVersion` stays 3.

Note: configs using `credentialRead` degrade fail-closed on older plugin
versions that reject unknown condition keys (the rule is dropped and trusted
configs block automatic approval until fixed).

### Fixed

- Failure-safe denial reasons now include the failure phase and the underlying
  error cause instead of a bare SDK reason word.

## [2.1.0] - 2026-09-17

### Added

- Inspect verified remote SSH scripts from bounded local evidence, with a
  SHA-256 check of the staged script before remote execution.
- Add `script command` to generate the guarded SSH invocation from a local file.
- Add the repository-only PRB-600 synthetic reviewer benchmark and publish
  results for nine complete model evaluations.
- Test V2 host connection rejection for unsafe URLs, missing authentication,
  and instance identity mismatch.

### Changed

- Clarify V1 and V2 configuration paths and document the limits of automatic
  approval and failure handling.

## [2.0.0] - 2026-09-16

### Added

- Separate OpenCode V1 and V2 server adapters with a shared evaluation engine.
- Isolated V2 reviewer sessions, validated structured output, authenticated
  cleanup, total review deadlines, and generation-aware status RPC.
- Dual raw TSX interface, host-aware installation, and separate pytest host harnesses.
- Compact V2 review progress strip with model, action, and elapsed time.

### Changed

- Require OpenCode V1 1.18.29 or newer, or the pinned V2 2.0.3 release.
- Preserve JSONC comments during installation and distinguish planned writes.
- Record independent review identity and application state for both hosts with audit schema 3.
- Verify compatibility with OpenCode V1 1.18.31 and reject missing TUI runtime
  dependencies during the build.

### Fixed

- Preserve valid denials below the automatic approval confidence threshold.
- Show unknown UI status after a watchdog timeout instead of inventing a manual request.
- Preserve reply acknowledgement ordering and bounded failure handling during shutdown or overload.
- Reject misspelled trusted policy condition values without allowing an unsafe
  fallback, and align UI review deadlines with the server budget.

## [1.3.3] - 2026-09-13

### Changed

- Bumped `@opencode-ai/plugin` to 1.18.30 and `@opentui/core`/`@opentui/solid`
  to 0.5.11, with `bun.lock` synchronized (dependency bumps only; no behavior
  change). `solid-js` stays pinned at 1.9.12, matching the exact peer
  requirement of `@opentui/solid`.

### Fixed

- The audit report reader no longer drops a complete line at the start of its
  bounded tail window: when the file exceeds the 64 MiB read cap, the reader
  peeks at the byte before the window and only strips the first line when it
  may be partial (no preceding newline). A window that starts at a line
  boundary now summarizes every line it read.
- A failed audit directory creation degrades the same way an append failure
  does: the record is lost, the failure is logged, and the writer never
  throws. Previously the mkdir rejection propagated to the caller and stuck
  to the cached promise; the writer now logs, drops the record, and retries
  the mkdir on the next record.

## [1.3.2] - 2026-09-12

### Added

- The TUI overlay now covers pending reviews: an in-flight review renders in
  the overlay panel while it runs, with resolved results kept below, so the
  user sees what is being decided instead of only learning the outcome.
- A live host-regression harness exercises provider tools and end-to-end
  review decisions against a real server, guarding the reviewer transport and
  the deterministic brake paths outside unit tests.

### Changed

- Bumped `@opencode-ai/plugin` to 1.18.28 and `@opentui/core`/`@opentui/solid`
  to 0.5.10, with `bun.lock` synchronized (dependency bumps only; no behavior
  change).
- The exact pending action now leads the reviewer evidence and reserves the
  head of the context budget, with actor, lineage, and intent sections
  following it — previously the action could be truncated away while context
  survived. Session lineage additionally records its origin (human root vs
  delegated), and whether the action evidence survived truncation is tracked
  explicitly so the reviewer judges a complete view of the action or the
  decision escalates.

### Fixed

- The redaction rule for auth-scheme tokens (`Bearer`/`Basic`/`Token`)
  treated the `-` in its character class as a range, so tokens containing
  dashes were never matched as a whole and could reach the reviewer
  unredacted; the dash is now a literal member of the class.
- Reviewer sessions now run in a scratch directory outside the project, so
  repository instructions (`AGENTS.md`, project config instructions, project
  MCP context) never enter the reviewer's system prompt; every tool is denied
  by a wildcard session permission rule that also covers MCP tools. If the
  isolated directory cannot be established, the review escalates to the human
  as a reviewer failure instead of running inside the project with degraded
  isolation.
- Automatic approval is now blocked while the trusted configuration is
  degraded or a material part of the pending action was elided from the
  evidence: invalid policy rules in trusted (global/inline) layers are
  rejected at load and keep auto-approval disabled until fixed, instead of a
  narrowed config silently permitting more.
- The shared per-directory git conversion-filter scan now parses
  NUL-delimited (`-z`) output, so a legal filter subsection containing a
  space (e.g. `[filter "a b"]`) is neutralized like any other instead of
  being mis-parsed and silently left active. A name containing `=` cannot be
  expressed through `-c` overrides, so it withholds the snapshot (fail
  closed) rather than arming the wrong key — same as the existing over-limit
  refusals.
- The deterministic emergency brake now peels `timeout`, `xargs`, and `watch`
  wrappers before judging the executable, so `timeout 5 curl …`, `watch -n 5
curl …`, and piped `xargs curl …` trip the secret-export brake and
  `timeout --signal=KILL 10s rm -rf /` trips root destruction. `timeout`
  skips its mandatory duration operand explicitly; benign commands under
  these wrappers (`watch ls`, `timeout 5 make`) stay quiet.
- Project config can no longer weaken trusted layers: null and wrong-type
  overrides are dropped instead of resetting defaults, the reviewer model
  and policy text are not project-settable, and malformed config files warn
  instead of silently degrading. User intent is attributed by session origin,
  so no child-session message counts as human authorization.
- Filesystem reads and writes in the decision path go through explicitly
  opened, verified descriptors: config layers are rejected when symlinked,
  non-regular, or oversized (a committed link to a FIFO or an endless source
  can no longer hang or exhaust startup); audit records are appended through
  a descriptor that refuses symlinked and non-regular targets and applies
  `0600` on creation; evidence file reads loop to completion so a short read
  is reported as truncated instead of partially included; and the audit
  report reader takes its size and bytes from the open descriptor instead of
  a racy stat-then-open pair.
- `opencode-permission-reviewer init` re-verifies each planned write against
  the current file before touching it: a file that drifted since planning
  (created, deleted, or turned malformed) aborts with a refusal instead of
  being merged or clobbered, new files are created exclusively, and backups
  claim their destination atomically instead of overwriting a collision.

## [1.3.1] - 2026-09-03

### Fixed

- The elapsed-time counter in the TUI review panel froze at its mount value:
  the elapsed text read no signal while evaluating, so the renderer evaluated
  it once and never again (the spinner kept animating, masking it). The text
  now reads the 250ms tick signal and advances for the lifetime of the panel,
  and negative clock skew is clamped. Regression-guarded by a headless render
  test that compiles the TUI with the same solid transform the host uses.

## [1.3.0] - 2026-09-01

### Added

- The reviewer now sees what the user answered in agent ask dialogs as scoped
  authorization evidence (`USER_ASK_DECISIONS` prompt section plus an additive
  `askDecisions` audit field; only the question and the selected option are
  captured). Configure with `askDecisions` (default `true`).

### Fixed

- The TUI overlay never rendered for npm-installed plugins: the app-slot
  factory rendered once at boot and never re-rendered, because it read no
  signal directly in its own scope. The factory now renders from direct signal
  reads, and `solid-js` is pinned to `@opentui/solid`'s exact peer so npm
  installs keep a single Solid runtime. Regression-guarded by headless slot
  contract tests and tarball-install checks.

## [1.2.4] - 2026-09-01

### Changed

- Bumped `@opencode-ai/plugin` to 1.18.25 and `@opentui/core`/`@opentui/solid`
  to 0.5.9, with `bun.lock` synchronized (dependency bumps only; no behavior
  change).

## [1.2.3] - 2026-08-25

### Changed

- Bumped `@opencode-ai/plugin` to 1.18.21, `@opentui/core`/`@opentui/solid`
  to 0.5.6, and `solid-js` to 1.9.15, with `bun.lock` synchronized
  (dependency bumps only; no behavior change). The OpenTUI updates pull in
  renderer fixes (stale mouse input, GNU Screen OSC 52 passthrough, Sixel
  fallback on Kitty).
- The live smoke harness now uses `opencode/mimo-v2.5-free` as its driver
  model after `opencode/deepseek-v4-flash-free` was retired from the gateway.

## [1.2.2] - 2026-08-20

### Fixed

- Text-mode reviews now re-prompt the reviewer once when the first response is
  missing, invalid, or unparseable, mirroring the auto-retry that `json_schema`
  mode already gets from OpenCode's `retryCount`. This absorbs the occasional
  flaky response from weaker models (e.g. `opencode-go/deepseek-v4-flash`) that
  previously escalated straight to "Manual review required". The retry is
  parsed with the same strict, fail-closed extractor, so it can never approve
  anything the first parse would not; a response that is still invalid after
  the retry escalates as before.
- Text-mode prompt now explicitly tells the reviewer not to echo the schema as
  an example (a schema copy plus a decision object in one response is
  ambiguous and escalates).

## [1.2.1] - 2026-08-18

### Changed

- Bumped `@opencode-ai/plugin` to 1.18.18 and `@opentui/core`/`@opentui/solid`
  to 0.5.3, with `bun.lock` synchronized (dependency bumps only; no behavior
  change).

## [1.2.0] - 2026-08-18

### Added

- New `outputFormat` config option (`json_schema` | `text`, default
  `json_schema`). `text` lets reviewer models that do not support OpenCode's
  `json_schema` structured-output format (e.g. `opencode-go/deepseek-v4-flash`)
  be used: the model emits its decision as plain JSON, which the plugin parses
  locally through the same strict `parseDecision` validation and
  `enforceDecision` invariants. Text-mode parsing is fail-closed: the response
  must be exactly one JSON object (optionally in a single code fence); any
  ambiguity escalates to a human. Text mode is safe but produces more
  escalations than structured output.

## [1.1.1] - 2026-08-08

### Fixed

- Fail-closed escalate→deny no longer invents a synthetic `ReviewDecision`
  (`risk_level: high`, `confidence: 1`) or a `reviewerOutcome` when no valid
  structured decision existed (timeout, invalid output, policy-manual, etc.).
  Real LLM `escalate` decisions keep `decision.outcome: "escalate"` under
  fail-closed deny.
- `ACTION_PURPOSE` now recovers prose from the exact assistant message that
  issued the tool call (`request.tool.messageID` / `callID`) before falling
  back to intent-derived evidence.
- Plugin no longer registers a no-op `tool.execute.after` hook; deprecated
  `annotateToolResult` remains exported for API compatibility.

## [1.1.0] - 2026-08-08

Non-interactive fail-closed mode and asymmetric agent feedback, without changing
the default interactive behavior.

### Added

- `escalationMode: "manual" | "deny"` (default `manual`). In `deny` mode every
  final internal escalation is converted to a reject with the original reason,
  so autonomous agents can run without human prompts while remaining fail-closed.
- Wired `riskPolicy.onInvalidDecision` and `riskPolicy.onReviewerFailure` so
  they harden invalid structured output and reviewer transport/timeout failures
  respectively (under `escalationMode: "manual"`). `escalationMode: "deny"`
  hardens every escalate path globally. Restrictive settings only block more.
- Central escalation disposition boundary (`applyEscalationDisposition`) applied
  after reviewer/policy/fail-safe produce `allow | deny | escalate`.
  `manual-superseded` is never converted.
- `ACTION_PURPOSE` evidence section in the reviewer prompt (agent-context →
  intent-derived → unavailable). Never invented; does not prove authorization.
- Additive audit/UI fields `reviewerOutcome` and `escalationDisposition` so
  reports and the TUI can distinguish an explicit deny from fail-closed
  escalate→deny (`schemaVersion` stays `2`).
- Trust-boundary clamps for `escalationMode` and risk-policy failure knobs
  (project config can only harden, never relax a trusted deny).

### Changed

- Approvals no longer annotate tool results. Allow is silent to the primary
  agent; deny still returns actionable feedback. `annotateToolResult` remains
  as a deprecated no-op for 1.x API compatibility.
- Reviewer system prompt version bumped to `2.1.0` (ACTION_PURPOSE guidance).
  Structured decision schema stays at version `2`.

### Fixed

- Partial project `riskPolicy` objects no longer wipe trusted
  `onInvalidDecision` / `onReviewerFailure` values back to defaults.

## [1.0.0] - 2026-08-07

The first stable release. The public configuration schema, the audit schema
(v2), and the OpenCode 1.x adapter contract are frozen for the 1.x line.

### Added

- Reference documentation: migration guide, threat model, policy reference,
  capability model, actor resolution, compatibility policy, and architecture
  decision records (`docs/`).
- Community health files: code of conduct, issue templates (bug report with
  adapter-diagnostics requirement, feature request with a safety checklist),
  pull-request template, and code owners.
- Release pipeline: tag-driven workflow that builds, publishes to npm with
  build provenance, generates SHA-256 checksums and a CycloneDX SBOM, and
  creates a GitHub Release with all artifacts attached (`.github/workflows/release.yml`).
- Security automation: CodeQL scan and Dependabot configuration.
- Coverage gate: `bun run test:coverage` enforces ≥ 90% global line coverage
  and 100% on safety-critical modules (decision, policy, emergency brake,
  event normalization, reply transport, redaction).

### Fixed

- TUI overlay renders again: the `./tui` export points at raw
  `dist/tui/tui.tsx` (copied by `scripts/copy-tui.ts`) instead of a prebundled
  JS file, so the OpenCode host compiles it with its own Solid/OpenTUI
  pipeline. The shipped TUI graph no longer pulls the server engine into the
  TUI process.
- Overlay selection no longer hides later reviews behind a stale manual toast:
  manual entries are excluded from the panel slot, in-flight reviews win over
  terminal results, and the start grace before "manual" is 15s (was 3s).
- UI status publishing treats the typed SDK `{ data, error }` resolve shape as
  a failure when `error` is set, and the declarative manual policy route emits
  a UI status. A failed `mode.push` no longer leaves the overlay half-registered.

### Changed

- Dropped the unused `@opentui/keymap` dependency.

## [0.9.0] - 2026-08-07

### Added

- Layered configuration: merges builtin defaults, global
  (`~/.config/opencode/permission-reviewer.jsonc`), project
  (`.opencode/permission-reviewer.jsonc`), and inline plugin options, with JSONC
  parsing support.
- Reviewer decision schema v2: `version: 2` is now required, and decisions must
  declare `scope_alignment` and `evidence_completeness`. In enforce mode, new
  deterministic gates escalate allows with misaligned scope or insufficient
  evidence. A model output that omits `version: 2` is rejected and routed to
  manual review, so a model that does not follow the v2 schema never produces an
  automatic decision.
- Audit schema v2: every record now carries `schemaVersion: 2`, `decisionSource`,
  an `actionHash` for cross-record correlation, per-phase timings, the reviewer
  model, evidence completeness, scope alignment, and actor
  `identitySource`/`confidence`. Capability and policy-trace objects remain
  additive, so v1 readers keep working.
- Isolated reply transport: permission replies flow through a dedicated module
  with a documented priority chain (public SDK reply with message, then public
  reply plus a feedback channel, then the authenticated raw transport, then
  refuse startup). Host capabilities are probed once at startup.
- Version gate: refuses to start against OpenCode v2-generation clients until
  their reply contract is verified.
- CLI subcommands via the `opencode-permission-reviewer` binary (no subcommand
  still runs `explain` for backward compatibility):
  - `doctor` — package/runtime versions, config sources with hashes, resolved
    model, policy mode and rule count, effective policy hash, audit-path
    writability.
  - `config print-effective` — resolved config and engine-equivalent policy hash.
  - `audit report` — summarizes the JSONL audit trail and flags unknown actors
    and records missing required fields.
- Public npm package: drops the private flag, points `main`/`types`/`exports` at
  the built `dist/` bundle, generates d.ts, rebuilds on install, and ships only
  `dist` plus docs (verified by a pack smoke test).
- TUI status publishing migrated to the typed v1 `client.tui.publish` API.
- Reviewer prompt v2.0.0 with new `EFFECTIVE_POLICY_SUMMARY`,
  `LOCAL_SESSION_CONTEXT`, and `REPOSITORY_CONTEXT` sections.

### Security

- Trust boundary: project config can no longer redirect or silence the audit
  trail (`auditPath`) or grant its own agent a higher-privilege profile
  (`actorProfiles`) — both are restricted to global/inline config.
- Project config can no longer downgrade a global `enforcementMode: "enforce"`
  to `observe`.
- Project policy rules are now combined with trusted (global/inline) rules
  instead of replacing them, so a repository can no longer erase a user's deny
  or manual rules by declaring an empty or narrower set.

### Changed

- Model decisions missing `version: 2` are rejected instead of defaulting
  missing v2 fields to unknown.

### Fixed

- Bare backtick command substitution (e.g. `echo \`whoami\``) is now correctly
  detected as dynamic instead of being treated as complete.
- Single-quoted literal strings (e.g. `echo 'literal $VAR'`) are no longer
  misdetected as dynamic.
- Malformed policy rule conditions no longer crash the engine — the rule is
  dropped defensively.
- JSONC trailing-comma stripping is now string-aware; `,}` or `,]` inside a
  string value is no longer corrupted.
- `audit report` expands `~` in `--path`, and `actionHash` excludes
  per-invocation tool IDs so identical commands correlate across runs.
- Importing the CLI module no longer runs the dispatcher, and the audit
  writability probe creates files with mode `0600`.

## [0.8.0] - 2026-08-06

### Added

- Static capability analysis for bash commands: structured facts for code
  execution, write effects, network, process side-effects, remote/git mutation,
  and privilege escalation, with heredoc bodies extracted before lexing and an
  honest completeness marker (complete / partial / opaque).
- Capability assessment threaded into the reviewer prompt as a new
  `CAPABILITY_ASSESSMENT` section and into the audit record as an additive
  capability snapshot.
- Declarative policy engine: evaluates capability and actor facts against
  declarative rules with most-restrictive resolution. Default rules ship empty,
  so observe mode produces zero behavior change.
- Enforce mode: manual/deny policy routes skip the LLM entirely; the emergency
  brake always runs first and is never weakened.
- `explain` CLI: dry-runs a bash command through the capability analyzer and
  policy engine without a running opencode, reading a permission request from a
  JSON fixture or stdin and printing the capability assessment and policy trace
  as JSON.
- Configurable risk × authorization matrix via `RiskPolicy` with conservative
  defaults that reproduce the previous behavior exactly, plus a
  `RepositoryTrust` type.
- Policy traces (effective policy hash, matched rules, final route, mode) in the
  audit record, with a counterfactual trace in observe mode.

## [0.7.0] - 2026-08-06

### Added

- Agent-aware context: the requesting tool's `agent`/`mode` is resolved from the
  session, walking parent sessions via the SDK with cycle/depth guards, and
  degrading honestly to "unknown" on any failure — a review always proceeds.
- Reviewer prompt sections `ACTOR_CONTEXT`, `SESSION_LINEAGE`,
  `DIRECT_USER_INTENT`, `DELEGATED_TASK`, and `EVIDENCE_COMPLETENESS` before
  `PENDING_PERMISSION`.
- Audit records gain an additive actor snapshot (identity completeness) and
  `rootSessionID`; the TUI shows the actor name.
- New config knobs: `enforcementMode` (default `observe`), `maxSessionDepth`,
  `maxParentSessions`, and `actorProfiles`.

### Changed

- Observe-only release: the decision schema and enforcement gates are
  untouched, so reviewer decisions do not change.

## [0.6.0] - 2026-08-06

### Changed

- Internal architecture boundary: the approval pipeline is extracted into a
  dedicated adapter, review coordinator, and evidence providers with
  byte-identical behavior — no user-facing behavior change versus 0.5.2.
- Audit records now carry an additive `schemaVersion: 1` (readers default
  missing values to 1).
- Tooling: ESLint 9, tsup ESM build, and Prettier are added; `bun run check`
  now runs format, lint, typecheck, tests, and build as a single gate.
