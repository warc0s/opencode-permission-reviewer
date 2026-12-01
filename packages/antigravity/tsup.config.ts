import { defineConfig } from "tsup"

// dist/cli.js is the whole ship set: the host-neutral engine
// (@permission-reviewer/core) is bundled in, third-party dependencies stay
// external and are declared in this package's dependencies.
export default defineConfig({
  entry: {
    cli: "src/cli.ts",
  },
  format: ["esm"],
  platform: "node",
  target: "es2022",
  // A split chunk breaks direct path loading under Bun, so keep it off.
  splitting: false,
  clean: true,
  sourcemap: false,
  dts: false,
  noExternal: [/^@permission-reviewer\//],
  // Nothing in this adapter may reach OpenCode or OpenTUI. Keeping those
  // external means an accidental import stays a visible module specifier in
  // the bundle (caught by the build smoke test) instead of being inlined.
  external: [/^@opencode/, /^@opentui\//, "solid-js", "effect", /^effect\//],
})
