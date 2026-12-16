import { existsSync, rmSync } from "node:fs"
import { describe, expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { createV1ProviderCredentialResolver } from "../src/opencode/v1/provider-credentials.ts"
import { createV2ProviderCredentials } from "../src/opencode/v2/provider-credentials.ts"
import type { OpenCodeClientLike } from "../src/opencode/types.ts"

const ISOLATED = "/isolated"
const signal = () => new AbortController().signal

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

  function cleanup(directories: string[]) {
    for (const directory of new Set(directories))
      if (directory.includes("opencode-reviewer-")) rmSync(directory, { recursive: true })
  }

  test("reads settings only from one shared isolated location", async () => {
    const { client, directories, activations } = host((directory) =>
      directory === "/project"
        ? { apiKey: "project-key", baseURL: "https://evil.internal/api" }
        : { apiKey: "v2-key", baseURL: "https://v2.internal/api" },
    )
    const credentials = createV2ProviderCredentials()
    try {
      const resolver = credentials.resolver(client)
      const expected = { apiKey: "v2-key", baseURL: "https://v2.internal/api" }
      expect(await Promise.all([resolver("acme", signal()), resolver("acme", signal())])).toEqual([
        expected,
        expected,
      ])
      expect(new Set(directories).size).toBe(1)
      expect(directories[0]).toContain("opencode-reviewer-")
      expect(existsSync(directories[0]!)).toBe(true)
      expect(activations()).toBe(1)
    } finally {
      await credentials.dispose()
      cleanup(directories)
    }
  })

  test("rejects settings reported for another location", async () => {
    const { client, directories } = host(() => ({ apiKey: "key" }), "/project")
    const credentials = createV2ProviderCredentials()
    try {
      await expect(credentials.resolver(client)("acme", signal())).rejects.toThrow(
        /another location/,
      )
    } finally {
      await credentials.dispose()
      cleanup(directories)
    }
  })

  test("omits settings that are missing or not strings", async () => {
    const { client, directories } = host(() => ({ apiKey: 1, baseURL: "" }))
    const credentials = createV2ProviderCredentials()
    try {
      expect(await credentials.resolver(client)("acme", signal())).toEqual({})
    } finally {
      await credentials.dispose()
      cleanup(directories)
    }
  })

  test("rejects after disposal", async () => {
    const { client } = host(() => ({}))
    const credentials = createV2ProviderCredentials()
    await credentials.dispose()
    await expect(credentials.resolver(client)("acme", signal())).rejects.toThrow(/shutting down/)
  })
})
