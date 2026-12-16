import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { analyzeCapability } from "../src/capability/bash-analyzer.ts"
import { parseCommand } from "../src/capability/command-parser.ts"
import { shellCommandSegmentsWithDirectory } from "../src/ssh-evidence.ts"

let root = ""

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "shell-directory-")))
  await mkdir(join(root, "sub", "deep"), { recursive: true })
  await mkdir(join(root, "other"))
})
afterAll(() => rm(root, { recursive: true, force: true }))

/** Where the tracker says the command marked `X` may run. */
function tracked(form: string) {
  const command = form.replaceAll("X", "marker")
  return shellCommandSegmentsWithDirectory(command, root).find((segment) =>
    segment.tokens.includes("marker"),
  )!
}

describe("working directory tracking", () => {
  // Forms whose directory is certain. The same text runs in bash with `pwd`.
  const certain = [
    "cd sub && X",
    "cd sub &&\nX",
    "cd sub && # note\nX",
    "cd missing || X",
    "cd sub || exit 1; X",
    "cd sub || exit 1\nX",
    "cd missing || exit 1; X",
    "cd sub || { echo no >&2; exit 1; }; X",
    "{ cd sub && X; }",
    "if cd sub; then X; fi",
    "if ! cd sub; then exit 1; fi; X",
    "if true; then cd sub && X; fi",
    "builtin cd sub && X",
    "time cd sub && X",
    "pushd sub >/dev/null && X",
    "cd sub && cd deep && X",
    "cd sub/deep && cd ../.. && X",
    "cd ~ && X",
    "cd /; X",
    "(cd sub && true); X",
    "cd sub && (cd deep && true) && X",
    "cd sub && (X)",
    "cd sub & X",
    "cd sub && X | cat",
    "f() { cd sub; }; X",
    "case a in a) cd sub && X;; esac",
  ]
  // The result depends on what exists, so the tracker must not pick one.
  const open = [
    "cd sub && true || true && X",
    "cd sub || (exit 1) && X",
    "while cd sub; do X; break; done",
    "cd sub; X",
    "cd missing; X",
    "cd sub || true; X",
    "cd missing || cd sub; X",
    "cd sub || cd other && X",
    "[ -d sub ] && cd sub; X",
    "[ -d nope ] && cd sub; X",
    "if [ -d sub ]; then cd sub; fi; X",
    "if [ -d nope ]; then cd sub || exit 1; fi; X",
    "cd sub || { cd other || exit 1; }; X",
    "cd sub && false || X",
    "f() { cd sub; }; f; X",
    "for d in sub; do cd $d && X; done",
    "pushd sub >/dev/null && popd >/dev/null && X",
    "cd sub && cd - >/dev/null && X",
    "! cd sub; X",
  ]

  for (const form of [...certain, ...open])
    test(`agrees with bash: ${form}`, () => {
      const run = Bun.spawnSync(["bash", "-c", form.replaceAll("X", "pwd")], {
        cwd: root,
        env: { PATH: process.env.PATH ?? "", HOME: homedir() },
        stderr: "ignore",
      })
      const actual = run.stdout.toString().trim().split("\n")[0]!
      const { directory, directories } = tracked(form)
      if (certain.includes(form)) {
        if (actual !== "") expect(directory).toBe(actual)
      } else {
        expect(directory).toBeUndefined()
        if (directories.length > 0) expect(directories).toContain(actual)
      }
    })
})

describe("capability facts by working directory", () => {
  const analyze = (command: string, workdir?: string | null) =>
    analyzeCapability(parseCommand(command), "/work/project", "/work/project", workdir)
  const writes = (command: string, workdir?: string | null) => {
    const { workspaceWrite, externalWrite, temporaryWrite } = analyze(command, workdir).writeEffects
    return [
      workspaceWrite.value === true && "workspace",
      externalWrite.value === true && "external",
      temporaryWrite.value === true && "temporary",
    ].filter(Boolean)
  }

  test("a relative write counts where the command runs", () => {
    expect(writes("rm -rf data")).toEqual(["workspace"])
    expect(writes("cd /etc && rm -rf data")).toEqual(["external"])
    expect(writes("cd /etc && echo a > hosts")).toEqual(["external"])
    expect(writes("cd /tmp/x && echo a > f")).toEqual(["temporary"])
    expect(writes("cd /etc && cat > f <<'EOF'\na\nEOF")).toEqual(["external"])
    expect(writes("cd sub && rm -rf data")).toEqual(["workspace"])
    expect(writes("(echo a) > /etc/hosts")).toEqual(["external"])
    expect(writes("cd /etc && { echo a; } > hosts")).toEqual(["external"])
    expect(writes("cd / && rm -rf work/project/dist")).toEqual(["workspace"])
    expect(writes("rm data", "/etc")).toEqual(["external"])
    expect(writes("find -delete", "/etc")).toEqual(["external"])
  })

  test("git changes count in the repository they name", () => {
    expect(writes("git commit -m x")).toEqual(["workspace"])
    expect(writes("git -C /srv/other commit -m x")).toEqual(["external"])
    expect(writes("cd /srv/other && git add .")).toEqual(["external"])
  })

  test("an uncertain directory rules out neither kind of write", () => {
    for (const [command, workdir] of [
      ["cd /etc; rm data"],
      ['cd "$DIR" && rm data'],
      ["env -C /etc rm data"],
      ["rm data", null],
    ] as Array<[string, null?]>)
      expect(writes(command, workdir), command).toEqual(["workspace", "external"])
    expect(analyze('cd "$DIR" && rm data').analysisWarnings.join()).toContain("unresolved")
  })

  test("a filesystem root reported as worktree is not a workspace", () => {
    const facts = analyzeCapability(parseCommand("rm /etc/hosts"), "/work/project", "/")
    expect(facts.writeEffects.externalWrite.value).toBe(true)
    expect(facts.writeEffects.workspaceWrite.value).not.toBe(true)
  })
})

describe("capability facts for indirect programs", () => {
  const analyze = (command: string) =>
    analyzeCapability(parseCommand(command), "/work/project", "/work/project")

  test("commands that run another program execute code", () => {
    for (const command of [
      'eval "$X"',
      "source ./env.sh",
      "./script.sh",
      "/tmp/x/run.sh",
      "npx cowsay",
      "uv run pytest",
      "npm start",
      "pytest-3",
    ])
      expect(analyze(command).executesCode.value, command).toBe(true)
    expect(analyze("ls -la").executesCode.value).not.toBe(true)
  })

  test("a more specific effect keeps the action class", () => {
    expect(analyze("nohup ./server").actionClass.value).toBe("persistence")
    expect(analyze("sudo ./install.sh").actionClass.value).toBe("privilege-escalation")
    expect(analyze("./script.sh").actionClass.value).toBe("code-execution")
  })

  test("program text in the command is ad-hoc code", () => {
    for (const command of [
      "python -Ic 'print(1)'",
      "node -p 1",
      "perl -ne 'print' f",
      "python <<'EOF'\nprint(1)\nEOF",
      "bash <<< 'ls'",
    ])
      expect(analyze(command).createsAdHocCode.value, command).toBe(true)
    for (const command of ["node app.js -p 80", "python app.py <<'EOF'\ndata\nEOF"])
      expect(analyze(command).createsAdHocCode.value, command).not.toBe(true)
  })

  test("a wrapper behind another wrapper is still seen", () => {
    expect(analyze("env A=1 sudo id").process.privilegeEscalation.value).toBe(true)
    expect(analyze("if sudo id; then :; fi").process.privilegeEscalation.value).toBe(true)
    expect(analyze("time nohup ./server").process.persistence.value).toBe(true)
  })

  test("versioned package managers install packages", () => {
    expect(analyze("pip3.12 install x").invokesPackageLifecycleScripts.value).toBe(true)
    expect(analyze("uv pip install x").invokesPackageLifecycleScripts.value).toBe(true)
  })
})
