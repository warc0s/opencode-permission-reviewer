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
missing API key, a reviewer error, and the review deadline all take the
failure-safe route. The hook answers `deny` on its own before agy's timeout.

The default matcher is `*`: every tool reaches the hook, a short list of
read-only tools is handed back to agy's own policy without review, and
everything else, unknown tools included, is reviewed. Writes to the reviewer's
or agy's own control files are never approved automatically.

## Usage from source

Requires Bun, agy, and a System One reviewer model with its API key exported in
the environment agy starts from. From the repository root:

```bash
bun install

# Register the hook in ~/.gemini/config/hooks.json (preview first)
bun packages/antigravity/src/cli.ts init --dry-run
bun packages/antigravity/src/cli.ts init

# Or for one repository, in <repo>/.agents/hooks.json
bun packages/antigravity/src/cli.ts init --project --directory /path/to/repo

# Check registration, config, model, API key and agy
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

- **System One models only.** A hook has no host session for a chat reviewer;
  any other model sends every reviewed call to the failure-safe route.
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
