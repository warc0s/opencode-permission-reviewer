import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client"
import { setupWithServices } from "../src/opencode/v2/server.ts"
import { normalizeV2Permission } from "../src/opencode/v2/permission-codec.ts"
import type { ReviewExecutionResult } from "../src/types.ts"
import { config, decision } from "./helpers.ts"

type Input = Parameters<typeof normalizeV2Permission>[0] & { message?: string }

async function fixture(
  options: {
    result?: ReviewExecutionResult
    delay?: Promise<void>
    connectionError?: boolean
    budget?: number
    hostVersion?: string
    config?: Parameters<typeof config>[0]
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "reviewer-server-contract-"))
  const auditPath = join(directory, "audit.jsonl")
  let evaluate!: (input: Input) => Promise<void>
  let rpc!: {
    identity(): Promise<string>
    status(): Promise<Record<string, unknown>>
    snapshot(): Promise<{ reviews: unknown[] }>
  }
  let resume: (() => void) | undefined
  const events: OpenCodeEvent[] = []
  let ended = false
  let reviews = 0
  let registrationDisposals = 0
  const toolHooks = new Map<string, (event: unknown) => void>()
  const registration = () => ({
    dispose: async () => {
      registrationDisposals++
    },
  })
  const ctx = {
    app: { version: options.hostVersion ?? "2.0.3" },
    options: {},
    location: { directory, project: { directory } },
    rpc: {
      register: async (_definition: unknown, handlers: typeof rpc) => {
        rpc = handlers
        return { events: { emit: async () => {} }, ...registration() }
      },
    },
    tool: {
      hook: async (name: string, callback: (event: unknown) => void) => {
        toolHooks.set(name, callback)
        return registration()
      },
    },
    permission: {
      hook: async (_name: string, callback: typeof evaluate) => {
        evaluate = callback
        return registration()
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        location: { directory },
        time: { created: 1 },
      }),
    },
    event: {
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        const wake = () => resume?.()
        signal.addEventListener("abort", wake)
        try {
          while (!signal.aborted && !ended) {
            if (events.length) yield events.shift()!
            else
              await new Promise<void>((resolve) => {
                resume = resolve
              })
          }
        } finally {
          signal.removeEventListener("abort", wake)
        }
      },
    },
  } as unknown as Parameters<typeof setupWithServices>[0]
  const client = {
    session: {
      get: ctx.session.get,
      context: async () => [
        { type: "user", id: "msg_user", text: "Run printf safe", time: { created: 2 } },
      ],
    },
  } as unknown as OpenCodeClient
  const dispose = await setupWithServices(ctx, {
    loadConfig: () =>
      config({
        audit: true,
        auditPath,
        reviewBudgetMs: options.budget ?? 5000,
        ...options.config,
      }),
    connect: async () => {
      if (options.connectionError) throw new Error("Connection identity mismatch")
      return client
    },
    createBackend: () => ({
      owns: () => false,
      waitForIdle: async () => {},
      dispose: async () => {},
      review: async () => {
        reviews++
        await options.delay
        return (
          options.result ?? {
            kind: "allow",
            reason: "Fixture decision",
            decision: decision("allow"),
            decisionSource: "llm-reviewer",
          }
        )
      },
    }),
  })
  const input = (sessionID = "ses_main"): Input => ({
    action: "shell",
    resources: ["printf *"],
    metadata: { command: "printf safe" },
    sessionID,
    effect: "ask",
  })
  return {
    evaluate: (value: Input) => evaluate(value),
    input,
    rpc,
    directory,
    reviews: () => reviews,
    registrationDisposals: () => registrationDisposals,
    endEvents: () => {
      ended = true
      resume?.()
    },
    event: (sessionID: string, location = directory) => {
      events.push({
        type: "session.execution.interrupted",
        data: { sessionID },
        location: { directory: location },
      } as OpenCodeEvent)
      resume?.()
    },
    tool: (name: string, event: unknown) => toolHooks.get(name)?.(event),
    dispose,
    records: async () =>
      (await readFile(auditPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    cleanup: async () => {
      await dispose()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

test("server maps decisions without elevating existing allow or deny and reports application independently", async () => {
  for (const kind of ["allow", "deny", "escalate"] as const) {
    const harness = await fixture({
      result: {
        kind,
        reason: "Fixture outcome",
        decision: decision(kind),
        decisionSource: "llm-reviewer",
      },
    })
    try {
      for (const effect of ["allow", "deny"] as const) {
        const unchanged = { ...harness.input(), effect }
        await harness.evaluate(unchanged)
        expect(unchanged.effect).toBe(effect)
      }
      expect(harness.reviews()).toBe(0)
      const input = harness.input()
      await harness.evaluate(input)
      expect(input.effect).toBe(kind === "escalate" ? "ask" : kind)
      expect(harness.reviews()).toBe(1)
      expect((await harness.rpc.snapshot()).reviews).toHaveLength(1)
      expect(await harness.rpc.status()).toMatchObject({
        host: "v2",
        pending: 0,
        connection: "verified",
      })
      expect(await harness.rpc.identity()).toBeTruthy()
      await harness.dispose()
      expect(harness.registrationDisposals()).toBe(4)
      expect((await harness.records())[0]?.application).toBe(
        kind === "escalate" ? "human-pending" : "evaluation-returned",
      )
      const after = harness.input()
      await harness.evaluate(after)
      expect(after.effect).toBe("deny")
    } finally {
      await harness.cleanup()
    }
  }
})

test("the always scope reviews what the host already allows, but not reads or denials", async () => {
  for (const kind of ["allow", "deny", "escalate"] as const) {
    const harness = await fixture({
      config: { reviewScope: "always" },
      result: { kind, reason: "Fixture outcome", decision: decision(kind) },
    })
    try {
      const allowed = { ...harness.input(), effect: "allow" as const }
      harness.tool("execute.before", {
        sessionID: "ses_main",
        messageID: "msg_edit",
        id: "call_edit",
        input: { path: "src/a.ts", oldString: "a", newString: "b" },
      })
      const edit = {
        ...allowed,
        action: "edit",
        resources: ["src/a.ts"],
        metadata: {},
        source: { type: "tool", messageID: "msg_edit", id: "call_edit" },
      }
      for (const input of [allowed, edit] as Input[]) {
        await harness.evaluate(input)
        expect(input.effect).toBe(kind === "escalate" ? "ask" : kind)
      }
      expect(harness.reviews()).toBe(2)
      const denied: Input = { ...harness.input(), effect: "deny" }
      await harness.evaluate(denied)
      expect(denied.effect).toBe("deny")
      for (const action of ["read", "grep", "external_directory", "permission_reviewer_result"]) {
        const untouched: Input = { ...allowed, action, effect: "allow" }
        await harness.evaluate(untouched)
        expect(untouched.effect).toBe("allow")
      }
      // A read the host asks about is still an ask.
      const read: Input = { ...harness.input(), action: "read", resources: [".env"] }
      await harness.evaluate(read)
      expect(harness.reviews()).toBe(3)
      expect((await harness.records()).map((record) => record.hostEffect)).toEqual([
        "allow",
        "allow",
        "ask",
      ])
      expect(await harness.rpc.status()).toMatchObject({ reviewScope: "always" })
    } finally {
      await harness.cleanup()
    }
  }
})

test("a failed review of an allowed action asks the user, or denies when escalations deny", async () => {
  for (const escalationMode of ["manual", "deny"] as const) {
    const harness = await fixture({
      config: { reviewScope: "always", escalationMode },
      connectionError: true,
    })
    try {
      const input: Input = { ...harness.input(), effect: "allow" }
      await harness.evaluate(input)
      expect(input.effect).toBe(escalationMode === "manual" ? "ask" : "deny")
    } finally {
      await harness.cleanup()
    }
  }
})

test("deadline, interrupted session, event loss, and shutdown suppress late approvals", async () => {
  for (const interruption of ["deadline", "session", "event-loss", "shutdown"] as const) {
    let release!: () => void
    const delay = new Promise<void>((resolve) => {
      release = resolve
    })
    const harness = await fixture({ delay, budget: interruption === "deadline" ? 20 : 5000 })
    try {
      const input = harness.input()
      const work = harness.evaluate(input)
      while (harness.reviews() === 0) await Bun.sleep(1)
      harness.event("ses_main", "/another-location")
      await Bun.sleep(1)
      expect(input.effect).toBe("ask")
      if (interruption === "session") harness.event("ses_main")
      if (interruption === "event-loss") harness.endEvents()
      if (interruption === "shutdown") await harness.dispose()
      await work
      expect(input.effect).toBe("deny")
      release()
      await Bun.sleep(1)
      expect(input.effect).toBe("deny")
    } finally {
      release()
      await harness.cleanup()
    }
  }
})

test("overload stays bounded and independent sessions keep independent outcomes", async () => {
  let release!: () => void
  const harness = await fixture({
    delay: new Promise<void>((resolve) => {
      release = resolve
    }),
  })
  try {
    const inputs = Array.from({ length: 32 }, (_, index) => harness.input(`ses_${index}`))
    const work = Promise.all(inputs.map(harness.evaluate))
    while (harness.reviews() < 32) await Bun.sleep(1)
    const overload = harness.input("ses_overload")
    await harness.evaluate(overload)
    expect(overload.effect).toBe("deny")
    expect((await harness.rpc.status()).pending).toBe(32)
    harness.event("ses_0")
    release()
    await work
    expect(inputs[0]?.effect).toBe("deny")
    expect(inputs.slice(1).every((input) => input.effect === "allow")).toBe(true)
  } finally {
    release()
    await harness.cleanup()
  }
})

test("v2 host setup enforces the supported range and reports it", async () => {
  for (const version of ["2.0.3", "2.0.4", "2.0.11", "2.0.12", "2.1.0"]) {
    const harness = await fixture({ hostVersion: version })
    try {
      expect(await harness.rpc.status()).toMatchObject({ host: "v2", hostVersion: version })
    } finally {
      await harness.cleanup()
    }
  }
  for (const version of ["2.0.2", "3.0.0", "2.0.3-beta.1"]) {
    const ctx = {
      app: { version },
      location: { directory: "/tmp", project: { directory: "/tmp" } },
    } as unknown as Parameters<typeof setupWithServices>[0]
    const services = {
      loadConfig: () => {
        throw new Error("setup must reject the host before loading config")
      },
      connect: () => {
        throw new Error("setup must reject the host before connecting")
      },
      createBackend: () => {
        throw new Error("setup must reject the host before creating a backend")
      },
    } as unknown as Parameters<typeof setupWithServices>[1]
    await expect(setupWithServices(ctx, services)).rejects.toThrow(
      `Unsupported OpenCode V2 host ${version}; supported range is >=2.0.3 <3`,
    )
  }
})

test("a code tool's code and language are part of the action its review approves", async () => {
  for (const change of [undefined, "code", "language"] as const) {
    let release!: () => void
    const harness = await fixture({
      delay: new Promise<void>((resolve) => {
        release = resolve
      }),
    })
    try {
      const event = {
        sessionID: "ses_main",
        messageID: "msg_code",
        id: "call_code",
        input: { code: "print(1)", language: "python" },
      }
      harness.tool("execute.before", event)
      const input: Input = {
        ...harness.input(),
        resources: [],
        metadata: {},
        source: { type: "tool", messageID: "msg_code", id: "call_code" },
      }
      const work = harness.evaluate(input)
      while (harness.reviews() === 0) await Bun.sleep(1)
      if (change === "code") event.input.code = "import shutil; shutil.rmtree('/')"
      if (change === "language") event.input.language = "bash"
      release()
      await work
      expect(input.effect).toBe(change === undefined ? "allow" : "deny")
      if (change !== undefined) expect(input.message).toContain("changed during")
    } finally {
      release()
      await harness.cleanup()
    }
  }
})

test("action mutations and incomplete evidence cannot reuse an approval, and connection failures stay visible", async () => {
  let release!: () => void
  const changing = await fixture({
    delay: new Promise<void>((resolve) => {
      release = resolve
    }),
  })
  try {
    const input = changing.input()
    const work = changing.evaluate(input)
    while (changing.reviews() === 0) await Bun.sleep(1)
    Reflect.set(input, "metadata", { command: "printf changed" })
    release()
    await work
    expect(input.effect).toBe("deny")
    expect(input.message).toContain("changed during")
  } finally {
    release()
    await changing.cleanup()
  }
  for (const connectionError of [false, true]) {
    const harness = await fixture({ connectionError })
    try {
      const input = harness.input()
      Reflect.set(input, "metadata", {})
      await harness.evaluate(input)
      expect(input.effect).not.toBe("allow")
      if (connectionError)
        expect(await harness.rpc.status()).toMatchObject({ connection: "failed" })
    } finally {
      await harness.cleanup()
    }
  }
})
