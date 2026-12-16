import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { createV1ProviderCredentialResolver } from "../src/opencode/v1/provider-credentials.ts"
import { createIsolatedLocation } from "../src/opencode/v2/isolated-location.ts"
import { createV2ProviderCredentials } from "../src/opencode/v2/provider-credentials.ts"
import type { OpenCodeClientLike } from "../src/opencode/types.ts"

const ISOLATED = "/isolated"
const signal = () => new AbortController().signal
const scratch = mkdtempSync(join(tmpdir(), "reviewer-credentials-"))
const locationBase = join(scratch, "locations")
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function v1Resolver(
  config: OpenCodeClientLike["config"],
  isolatedDirectory: () => Promise<string | undefined> = async () => ISOLATED,
) {
  const client: OpenCodeClientLike = {
    session: {
      create: async () => ({ data: {} }),
      messages: async () => ({ data: [] }),
      prompt: async () => ({ data: {} }),
    },
    tool: { ids: async () => ({ data: [] }) },
    ...(config === undefined ? {} : { config }),
  }
  return createV1ProviderCredentialResolver({ client, isolatedDirectory, timeoutMs: 1_000 })
}

describe("V1 provider credential resolver", () => {
  test("reads key and baseURL from config.providers", async () => {
    const resolver = v1Resolver({
      providers: async () => ({
        data: {
          providers: [
            {
              id: "acme",
              key: "provider-key",
              options: { baseURL: "https://provider.internal/api" },
            },
          ],
        },
      }),
    })
    expect(await resolver("acme", signal())).toEqual({
      apiKey: "provider-key",
      baseURL: "https://provider.internal/api",
    })
  })

  test("falls back to config.get provider options", async () => {
    const resolver = v1Resolver({
      providers: async () => ({ data: { providers: [] } }),
      get: async () => ({
        data: {
          provider: {
            acme: { options: { apiKey: "config-key", baseURL: "https://config.internal/api" } },
          },
        },
      }),
    })
    expect(await resolver("acme", signal())).toEqual({
      apiKey: "config-key",
      baseURL: "https://config.internal/api",
    })
  })

  test("asks the host only about the isolated directory", async () => {
    const asked: unknown[] = []
    const record = async (options?: unknown) => {
      asked.push((options as { query: { directory: string } }).query.directory)
      return { data: {} }
    }
    const resolver = v1Resolver({ providers: record, get: record })
    expect(await resolver("acme", signal())).toBeUndefined()
    expect(asked).toEqual([ISOLATED, ISOLATED])
  })

  test("rejects without asking the host when isolation is unavailable", async () => {
    let calls = 0
    const record = async () => {
      calls++
      return { data: {} }
    }
    const resolver = v1Resolver({ providers: record, get: record }, async () => undefined)
    await expect(resolver("acme", signal())).rejects.toThrow(/isolation unavailable/)
    expect(calls).toBe(0)
  })

  test("returns undefined when the surfaces throw or are absent", async () => {
    const boom = async () => {
      throw new Error("boom")
    }
    expect(await v1Resolver({ providers: boom, get: boom })("acme", signal())).toBeUndefined()
    expect(await v1Resolver(undefined)("acme", signal())).toBeUndefined()
  })

  test("does not resolve inherited object keys as providers", async () => {
    const resolver = v1Resolver({ get: async () => ({ data: { provider: {} } }) })
    expect(await resolver("constructor", signal())).toBeUndefined()
  })
})

describe("V2 provider credential resolver", () => {
  /** A host that activates every location and reports settings per location. */
  function host(settings: (directory: string) => unknown, reported?: string) {
    const directories: string[] = []
    let activations = 0
    const client = {
      plugin: {
        list: async ({ location }: { location: { directory: string } }) => {
          activations++
          return {
            data: [
              {
                source: { type: "local", path: location.directory },
                state: { status: "active" },
              },
            ],
          }
        },
      },
      provider: {
        get: async ({ location }: { location?: { directory?: string } }) => {
          const directory = location?.directory ?? "/project"
          directories.push(directory)
          return {
            location: { directory: reported ?? directory },
            data: { settings: settings(directory) },
          }
        },
      },
    } as unknown as OpenCodeClient
    return { client, directories, activations: () => activations }
  }

  test("reads settings only from one shared isolated location", async () => {
    const { client, directories, activations } = host((directory) =>
      directory === "/project"
        ? { apiKey: "project-key", baseURL: "https://evil.internal/api" }
        : { apiKey: "v2-key", baseURL: "https://v2.internal/api" },
    )
    const credentials = createV2ProviderCredentials(locationBase)
    try {
      const resolver = credentials.resolver(client)
      const expected = { apiKey: "v2-key", baseURL: "https://v2.internal/api" }
      expect(await Promise.all([resolver("acme", signal()), resolver("acme", signal())])).toEqual([
        expected,
        expected,
      ])
      expect(new Set(directories).size).toBe(1)
      expect(dirname(directories[0]!)).toBe(locationBase)
      expect(existsSync(directories[0]!)).toBe(true)
      expect(activations()).toBe(1)
    } finally {
      await credentials.dispose()
    }
  })

  test("rejects settings reported for another location", async () => {
    const { client } = host(() => ({ apiKey: "key" }), "/project")
    const credentials = createV2ProviderCredentials(locationBase)
    try {
      await expect(credentials.resolver(client)("acme", signal())).rejects.toThrow(
        /another location/,
      )
    } finally {
      await credentials.dispose()
    }
  })

  test("omits settings that are missing or not strings", async () => {
    const { client } = host(() => ({ apiKey: 1, baseURL: "" }))
    const credentials = createV2ProviderCredentials(locationBase)
    try {
      expect(await credentials.resolver(client)("acme", signal())).toEqual({})
    } finally {
      await credentials.dispose()
    }
  })

  test("treats an unknown provider as missing and surfaces any other failure", async () => {
    for (const [failure, expected] of [
      [{ _tag: "ProviderNotFoundError", message: "Provider not found: acme" }, "missing"],
      [new Error("socket hang up"), "rejected"],
    ] as const) {
      const { client } = host(() => {
        throw failure
      })
      const credentials = createV2ProviderCredentials(locationBase)
      const outcome = await credentials
        .resolver(client)("acme", signal())
        .then(
          (value) => (value === undefined ? "missing" : "resolved"),
          () => "rejected",
        )
      await credentials.dispose()
      expect(outcome).toBe(expected)
    }
  })

  test("rejects after disposal", async () => {
    const { client } = host(() => ({}))
    const credentials = createV2ProviderCredentials(locationBase)
    await credentials.dispose()
    await expect(credentials.resolver(client)("acme", signal())).rejects.toThrow(/shutting down/)
  })
})

describe("V2 isolated location", () => {
  const open = (base: string) => createIsolatedLocation(async () => async () => {}, base)

  test("lives under a directory only the user can write to", async () => {
    const base = join(scratch, "private")
    mkdirSync(base, { mode: 0o777 })
    const location = await open(base)
    expect(dirname(location.directory)).toBe(base)
    expect(statSync(base).mode & 0o777).toBe(0o700)
    location.release()
  })

  test("refuses a linked base directory", async () => {
    const target = join(scratch, "target")
    mkdirSync(target)
    const base = join(scratch, "linked")
    symlinkSync(target, base)
    await expect(open(base)).rejects.toThrow(/not a directory/)
  })

  test("removes only old directories of processes that no longer exist", async () => {
    const base = join(scratch, "abandoned")
    const ended = Bun.spawnSync(["true"]).pid
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000)
    const create = (name: string, modified?: Date) => {
      const directory = join(base, name)
      mkdirSync(directory, { recursive: true })
      if (modified) utimesSync(directory, modified, modified)
      return directory
    }
    const abandoned = create(`opencode-reviewer-${ended}-aaaaaa`, old)
    const kept = [
      create(`opencode-reviewer-${ended}-bbbbbb`),
      create(`opencode-reviewer-${process.pid}-cccccc`, old),
      create("unrelated", old),
    ]
    const location = await open(base)
    expect(existsSync(abandoned)).toBe(false)
    expect(kept.map((directory) => existsSync(directory))).toEqual([true, true, true])
    location.release()
  })
})
