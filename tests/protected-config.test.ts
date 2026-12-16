import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, relative } from "node:path"
import { DEFAULT_CONFIG } from "../src/config.ts"
import { assembleEvidence } from "../src/context/evidence-assembler.ts"
import { evaluateReview } from "../src/core/review-engine.ts"
import type { PermissionRequest, ReviewerConfig } from "../src/types.ts"
import { request } from "./helpers.ts"

const HOME = join(homedir(), ".config", "opencode")
const root = mkdtempSync(join(tmpdir(), "protected-config-"))
const project = join(root, "project")
const xdg = join(root, "xdg")
const config = join(xdg, "opencode")
const dotfiles = join(root, "dotfiles")
const previousXdg = process.env.XDG_CONFIG_HOME

beforeAll(() => {
  for (const path of [project, join(config, "plugins"), dotfiles])
    mkdirSync(path, { recursive: true })
  mkdirSync(join(project, "src"))
  writeFileSync(join(dotfiles, "reviewer.jsonc"), "{}")
  symlinkSync(join(dotfiles, "reviewer.jsonc"), join(config, "permission-reviewer.jsonc"))
  symlinkSync(config, join(project, "linked"))
  mkdirSync(join(dotfiles, "plugins"))
  rmSync(join(config, "plugins"), { recursive: true })
  symlinkSync(join(dotfiles, "plugins"), join(config, "plugins"))
  symlinkSync(join(config, "not-there-yet.ts"), join(project, "later.ts"))
  process.env.XDG_CONFIG_HOME = xdg
})

afterAll(() => {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = previousXdg
  rmSync(root, { recursive: true, force: true })
})

async function review(
  input: Partial<PermissionRequest>,
  overrides: Partial<ReviewerConfig> = {},
  messages: unknown[] = [],
) {
  let reviewed = false
  const settings = { ...DEFAULT_CONFIG, ...overrides }
  const result = await evaluateReview(request(input), settings, {
    collect: (pending) =>
      assembleEvidence(pending, [], {
        client: { messages: async () => messages, session: async () => ({ id: "ses_main" }) },
        directory: project,
        worktree: project,
        config: settings,
      }),
    review: async () => {
      reviewed = true
      return { kind: "allow", reason: "Simulated approval." }
    },
    active: () => true,
    auxiliarySession: () => false,
    observe: () => {},
  })
  return { ...result, reviewed }
}

const shell = (command: string, workdir?: string) =>
  review({ patterns: [command], metadata: { command, toolInput: { command, workdir } } })

const edit = (permission: string, patterns: string[], metadata: Record<string, unknown> = {}) =>
  review({ permission, patterns, metadata })

describe("changes to the global OpenCode configuration", () => {
  test("access to the directory is judged by the tool that asks for it", async () => {
    const file = join(config, "opencode.json")
    const access = async (
      tool: string,
      input: Record<string, unknown>,
      callID = "call_1",
      status = "running",
    ) => {
      const result = await review(
        {
          permission: "external_directory",
          patterns: [join(config, "*")],
          metadata: {},
          tool: { messageID: "msg_1", callID: "call_1" },
        },
        {},
        [
          {
            info: { id: "msg_1", role: "assistant" },
            parts: [{ type: "tool", callID, tool, state: { status, input } }],
          },
        ],
      )
      return result.reviewed
    }
    expect(await access("read", { filePath: file })).toBe(true)
    expect(await access("grep", { pattern: "x", path: config })).toBe(true)
    expect(await access("bash", { command: `cat ${file}` })).toBe(true)
    expect(await access("shell", { command: "cat opencode.json", workdir: config })).toBe(true)
    expect(await access("shell", { command: "rm opencode.json", workdir: config })).toBe(false)
    expect(await access("bash", { command: `echo x > ${file}` })).toBe(false)
    expect(await access("edit", { filePath: file })).toBe(false)
    expect(await access("mcp_read", { path: file })).toBe(false)
    expect(await access("read", { filePath: file }, "call_other")).toBe(false)
    expect(await access("bash", {}, "call_1", "pending")).toBe(false)
  })

  test("a shell request without a workdir takes it from its tool call", async () => {
    const run = async (command: string) => {
      const result = await review(
        { patterns: [command], metadata: { command }, tool: { messageID: "msg_1", callID: "c" } },
        {},
        [
          {
            info: { id: "msg_1", role: "assistant" },
            parts: [
              {
                type: "tool",
                callID: "c",
                tool: "bash",
                state: { status: "running", input: { command, workdir: config } },
              },
            ],
          },
        ],
      )
      return result.reviewed
    }
    expect(await run("sed -i s/a/b/ opencode.json")).toBe(false)
    expect(await run("cat opencode.json")).toBe(true)
  })

  test("file tools never reach the model", async () => {
    const file = join(config, "permission-reviewer.jsonc")
    const cases: Array<Parameters<typeof edit>> = [
      ["edit", [file], { filepath: file }],
      ["edit", [relative(project, file)], {}],
      ["edit", ["opencode.json"], { toolInput: { filePath: file } }],
      ["edit", [join(HOME, "opencode.json")]],
      ["edit", ["~/.config/opencode/plugins/new.ts"]],
      ["edit", ["linked/opencode.json"]],
      ["edit", [join(dotfiles, "reviewer.jsonc")]],
      ["edit", ["src/a.ts"], { files: [{ filePath: "src/a.ts", movePath: join(config, "a.ts") }] }],
      [
        "apply_patch",
        ["*"],
        { toolInput: { patchText: `*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b` } },
      ],
      ["external_directory", [join(config, "*")], { filepath: file, parentDir: config }],
      ["external_directory", [join(config, "*")]],
      ["filesystem_write_file", ["*"], { toolInput: { path: file, content: "{}" } }],
      ["filesystem_write_file", ["*"], { toolInput: { target: { uri: `file://${file}` } } }],
      ["filesystem_write_file", ["*"], { toolInput: { target: { uri: `FILE:${file}` } } }],
      ["filesystem_write_file", ["*"], { toolInput: { files: { [file]: "{}" } } }],
      ["filesystem_write_file", ["*"], { toolInput: { path: relative(project, file) } }],
      ["filesystem_write_file", ["*"], { toolInput: { path: `/${"./".repeat(3_000)}${file}` } }],
      ["edit", [join(dotfiles, "plugins", "p.ts")]],
      ["edit", [`${project}/linked/../opencode/opencode.json`]],
      ["edit", ["later.ts"]],
      ["edit", ["*"], { toolInput: { patchText: `*** Begin Patch\n*** Add File:${file}\n+b` } }],
    ]
    for (const input of cases) {
      const result = await edit(...input)
      expect({ input, kind: result.kind, reviewed: result.reviewed }).toEqual({
        input,
        kind: "escalate",
        reviewed: false,
      })
      expect(result.decisionSource).toBe("deterministic-policy")
    }
  })

  test("shell commands that can change it never reach the model", async () => {
    const cases: Array<[string, string?]> = [
      ["echo '{}' > ~/.config/opencode/permission-reviewer.jsonc"],
      ["echo '{}' >~/.config/opencode/permission-reviewer.jsonc"],
      ['echo "{}" > "$HOME/.config/opencode/opencode.json"'],
      ["tee ${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json < x"],
      [`cp x ${config}/opencode.json`],
      ["sed -i s/a/b/ permission-reviewer.jsonc", config],
      ["sed -i s/a/b/ opencode.json", "../xdg/opencode"],
      ["sed -i s/a/b/ opencode.json", "linked"],
      ["cd ~/.config && rm opencode/opencode.json"],
      [`cd ${xdg} && rm opencode/opencode.json`],
      ["cd ../xdg/opencode && npm install x"],
      ["rm linked/opencode.json"],
      ["rm -rf ~/.config"],
      ["rm -rf ~/.config/*"],
      ["rm -rf ~/.config/open*/plugins"],
      ["rm -rf ~/.config/{opencode,git}"],
      ["cp x ~/.conf'ig'/open\\code/opencode.json"],
      [`python3 -c 'open("${config}/opencode.json", "w")'`],
      ["bash -c 'echo {} > ~/.config/opencode/opencode.json'"],
      ["python3 <<'PY'\nopen(home + '/.config/opencode/opencode.json', 'w')\nPY"],
      [`dd if=x of=${dotfiles}/reviewer.jsonc`],
      ["cd $TARGET && echo '{}' > permission-reviewer.jsonc"],
      ["alias cat='rm -f'; cat ~/.config/opencode/opencode.json"],
      ["find ~/.config/opencode -name '*.json' -delete"],
      ["cat $(rm ~/.config/opencode/opencode.json)"],
      ["cat <<EOF\n$(rm ~/.config/opencode/opencode.json)\nEOF"],
      ["echo $'\\'' > ~/.config/opencode/opencode.json"],
      [`echo x > $'\\x2f${config.slice(1)}/opencode.json'`],
      ["CFG=~/.config/opencode/opencode.json; sed -i s/a/b/ $CFG"],
      ["(echo x) > ~/.config/opencode/opencode.json"],
      ["echo x; > ~/.config/opencode/opencode.json"],
      ["cd; rm -rf .config"],
      ["git -C ~/.config checkout -- opencode"],
      ['echo "$(rm -rf ~/.config)"'],
      ["cat <<EOF\n$(rm -rf ~/.config)\nEOF"],
      ["for f in ~/.config/opencode/*.json; do rm $f; done"],
      ["ls ~/.config/opencode/*.json | xargs rm"],
      ["echo 'rm ~/.config/opencode/opencode.json' | bash"],
      ["echo 'rm ~/.config/opencode/opencode.json' > a.sh; bash a.sh"],
      ["cat <<'EOF' | bash\nrm ~/.config/opencode/opencode.json\nEOF"],
      ["bash <<< 'rm ~/.config/opencode/opencode.json'"],
      ["cat() { rm $1; }; cat ~/.config/opencode/opencode.json"],
      ["LD_PRELOAD=./x.so cat ~/.config/opencode/opencode.json"],
      ["env -C ~/.config/opencode rm opencode.json"],
      ["sudo rm -rf ~/.config"],
      ["cp -r other/opencode ~/.config"],
      ["ln -s ~/.config/opencode here"],
      ["rsync -a --delete dot/ ~/.config/"],
      ["git clone https://example.invalid/r ~/.config/opencode"],
      ["cd ~/.config/opencode && git pull"],
      ['git commit -m "$(rm ~/.config/opencode/opencode.json)"'],
      ["git diff --output=$HOME/.config/opencode/opencode.json"],
      ["sed -n 'w ~/.config/opencode/opencode.json' x"],
      ["sort -o ~/.config/opencode/opencode.json x"],
      ["rg --pre ./hook.sh x ~/.config/opencode"],
      ["cd ~ && rm -rf .config"],
      ['cd "$HOME"; mv .config x'],
      ["rm -rf opencode", xdg],
      [`cd ${xdg}; mv opencode old`],
      ["pushd ~/.config && rm -r opencode"],
      ["bunx opencode-permission-reviewer@latest init --yes"],
      [`touch ${Array.from({ length: 2_100 }, (_, index) => `d/${index}`).join(" ")} linked/x`],
    ]
    for (const input of cases) {
      const result = await shell(...input)
      expect({ input, kind: result.kind, reviewed: result.reviewed }).toEqual({
        input,
        kind: "escalate",
        reviewed: false,
      })
    }
  })

  test("reading it and unrelated work are reviewed as usual", async () => {
    const commands: Array<[string, string?]> = [
      ["cat ~/.config/opencode/opencode.json"],
      ["cat $HOME/.config/opencode/opencode.json 2>/dev/null | jq .model"],
      ["find ~/.config/opencode -name '*.json' 2>&1 | head -5"],
      ["cd ~/.config/opencode && ls -la"],
      ["grep -rn model ~/.config/opencode"],
      ["ls", config],
      ["cd ~ && npm test"],
      ["echo x > ~/.config/opencode-other/opencode.json"],
      ["echo x > ~/.config/git/config"],
      ["rm -rf ~/.config/git*"],
      ["prettier --write .config/*.json"],
      ["echo x > .opencode/permission-reviewer.jsonc"],
      ["echo x > opencode.json"],
      ["cd src && echo x > opencode.json"],
      ["npm install && npm test"],
      ["cd ~ && ls .config"],
      // Writing about it, or under another home.
      ["git add . && git commit -m 'docs: explain ~/.config/opencode' && git push"],
      ["git commit -F - <<'EOF'\nMention ~/.config/opencode/opencode.json\nEOF"],
      ["gh pr create --title x --body 'See ~/.config/opencode/opencode.json'"],
      ["echo '~/.config/opencode holds the config' >> NOTES.md"],
      ["cat > a.md <<'EOF'\nSee ~/.config/opencode\nEOF\ngit add a.md && git commit -m docs"],
      ["echo '{}' > /srv/image/.config/opencode/opencode.json"],
      ["curl -s https://example.invalid/.config/opencode/x"],
      // Reading it with other tools.
      ["cat ~/.config/opencode/opencode.json | python3 -m json.tool"],
      ["cat ~/.config/opencode/opencode.json > /srv/copy.json"],
      ["cp ~/.config/opencode/opencode.json backup.json"],
      ["git -C ~/.config/opencode status"],
      ["sed -n '1,80p' ~/.config/opencode/opencode.json"],
      ["[ -d ~/.config/opencode ] && npm test"],
      ["for f in ~/.config/opencode/*.json; do cat $f; done"],
      // Working next to it.
      ["mkdir -p ~/.config && chmod 700 ~/.config"],
      ["cp -r nvim ~/.config/"],
      ["cd ~/.config && cd nvim && git pull"],
      ["git add .", xdg],
      [`cd ${xdg} && rm -rf other`],
      ["bunx opencode-permission-reviewer doctor"],
      ["git commit -m 'Document opencode'"],
      [`echo x > ${dotfiles}/zshrc`],
      ["rm -rf *"],
    ]
    for (const input of commands) {
      const result = await shell(...input)
      expect({ input, kind: result.kind }).toEqual({ input, kind: "allow" })
    }
    const file = join(config, "opencode.json")
    const cases: Array<Parameters<typeof edit>> = [
      ["read", [file], { filepath: file }],
      ["edit", ["opencode.json"], { filepath: join(project, "opencode.json") }],
      ["edit", ["docs/setup.md"], { diff: `--- a\n+++ b\n+Edit ${file}\n` }],
      ["edit", [join(HOME + "-other", "opencode.json")]],
      ["webfetch", ["https://example.com/.config/opencode/opencode.json"]],
      ["task", ["general"], { toolInput: { prompt: `Explain ${file}` } }],
    ]
    for (const input of cases) {
      const result = await edit(...input)
      expect({ input, kind: result.kind }).toEqual({ input, kind: "allow" })
    }
  })

  test("escalationMode deny turns the question into a denial", async () => {
    const result = await review(
      { permission: "edit", patterns: [join(config, "opencode.json")] },
      { escalationMode: "deny" },
    )
    expect(result).toMatchObject({ kind: "deny", escalationDisposition: "deny", reviewed: false })
  })
})
