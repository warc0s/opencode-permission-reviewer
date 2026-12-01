# antigravity-permission-reviewer

Policy-aware permission reviewer for Antigravity CLI (`agy`). It registers a `PreToolUse` hook that runs every tool call agy is
about to make through the same host-neutral review engine as
[`opencode-permission-reviewer`](https://www.npmjs.com/package/opencode-permission-reviewer):
deterministic policy first, then a reviewer model, and a failure-safe
escalation whenever the review cannot finish.

This package is not published yet. Until its first release, run it from a
checkout of the repository:

```bash
bun install
bun packages/antigravity/src/cli.ts init --dry-run
bun packages/antigravity/src/cli.ts init
bun packages/antigravity/src/cli.ts doctor
```

Hooks registered from an earlier layout of the repository point at the old
script path; run `init` again after updating the checkout.

The full documentation (configuration, decisions, setup and limitations) is in
the [repository README](https://github.com/warc0s/opencode-permission-reviewer#antigravity-in-development).

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
