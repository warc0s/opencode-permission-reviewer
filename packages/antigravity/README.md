# antigravity-permission-reviewer

Policy-aware permission reviewer for Antigravity CLI (`agy`). It registers a
`PreToolUse` hook that runs every tool call agy is about to make through the
same host-neutral review engine as
[`opencode-permission-reviewer`](https://www.npmjs.com/package/opencode-permission-reviewer):
deterministic policy first, then a reviewer model, and a failure-safe
escalation whenever the review cannot finish.

> [!IMPORTANT]
> This package is in development and **not published** (`"private": true`).
> There is nothing to install from npm yet; run it from a checkout of the
> repository as shown below.

## How it works

agy starts one short-lived process per tool call selected by the hook's
matcher, sends the call as JSON on stdin, and reads one JSON decision from
stdout. The reviewer runs the emergency brake, the declarative policy, evidence
enrichment, the reviewer model, and the deterministic approval invariants, then
answers:

| Review result       | agy decision   |
| ------------------- | -------------- |
| Approve             | `auto_approve` |
| Deny                | `deny`         |
| Escalate to a human | `force_ask`    |

With `escalationMode: "deny"`, escalations become `deny`. No internal failure
becomes an approval: invalid input, an unloadable or degraded configuration, a
missing API key or `opencode`, a reviewer error, and the review deadline all
take the failure-safe route. The hook answers `deny` on its own before agy's
timeout.

## Reviewer backends

- **System One models** are called directly on the provider API; export the
  key in the environment agy starts from.
- **Any other model** (for example the default `openai/gpt-6-luna`, variant
  `medium`, on a ChatGPT subscription) runs through your installed OpenCode:
  one `opencode run` per review against the OpenCode background service, in a
  private reviewer location outside the workspace whose config disables every
  plugin but the built-in providers (no tools, MCP, skills, `AGENTS.md`, or a
  globally installed `opencode-permission-reviewer`), with an agent that denies
  every permission and runs one step. The evidence goes on stdin, the process
  gets a minimal environment and a binary from an absolute `PATH` entry outside
  the workspace, and the answer is read back from the exported session: it
  counts only if it is one valid decision from the configured model and
  variant, with no tool calls. The session is deleted afterwards.

  Requires OpenCode 2 on agy's `PATH`, `opencode service start`, and the
  provider logged in (`opencode auth login`). The text decision format is
  always used (`outputFormat` does not apply).

The default matcher is `*`: every tool reaches the hook, a short list of
read-only tools is handed back to agy's own policy without review, and
everything else, unknown tools included, is reviewed. Writes to the reviewer's
or agy's own control files are never approved automatically.

## Usage from source

Requires Bun, agy, and either OpenCode 2 (see above) or a System One reviewer
model with its API key exported in the environment agy starts from. From the
repository root:

```bash
bun install

# Register the hook in ~/.gemini/config/hooks.json (preview first)
bun packages/antigravity/src/cli.ts init --dry-run
bun packages/antigravity/src/cli.ts init

# Or for one repository, in <repo>/.agents/hooks.json
bun packages/antigravity/src/cli.ts init --project --directory /path/to/repo

# Check registration, config, model, API key or OpenCode, and agy
bun packages/antigravity/src/cli.ts doctor

# Remove only the reviewer's registration
bun packages/antigravity/src/cli.ts uninstall
```

`bun packages/antigravity/src/cli.ts help` lists every command and option.
The registered hook stores the absolute path of the CLI script. Hooks
registered before the workspace layout point at the old
`src/antigravity/cli.ts` path: run `init` again (with the same scope) after
updating the checkout, and confirm with `doctor`.

The configuration lives in the `harnesses.antigravity` section of
`~/.config/permission-reviewer/config.jsonc`, in
`~/.gemini/config/permission-reviewer.jsonc`, or in
`<project>/.agents/permission-reviewer.jsonc` (which can only harden).

## Limitations

- **OpenCode route.** Needs the background service already running (the hook
  never starts it); `doctor` cannot verify the provider login, quota or the
  model's answer without spending a review; a run cut short by the deadline
  can leave its session in the OpenCode history.
- **No reasoning escalation reviewer.** `escalationReviewer` is ignored.
- **No TUI.** agy shows its own prompt for escalations.
- **No state between calls.** Each tool call is a separate process.
- **No session lineage.** Each conversation is reviewed as a top-level session.
- **Headless mode.** With `agy -p` nobody can answer `force_ask`, so an
  escalation is effectively a denial.

The full documentation (configuration layers, tool mapping, decisions, setup,
and limitations) is in the
[repository README](https://github.com/warc0s/opencode-permission-reviewer#antigravity-in-development).
The adapter's place in the codebase is described in
[`ARCHITECTURE.md`](../../ARCHITECTURE.md).

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
