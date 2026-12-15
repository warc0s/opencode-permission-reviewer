import { describe, expect, test } from "bun:test"
import { createV1ProviderCredentialResolver } from "../src/opencode/v1/provider-credentials.ts"
import { createV2ProviderCredentialResolver } from "../src/opencode/v2/provider-credentials.ts"
import type { OpenCodeClientLike } from "../src/opencode/types.ts"

function v1Client(overrides: Partial<OpenCodeClientLike> = {}): OpenCodeClientLike {
  return {
    session: {
      create: async () => ({ data: {} }),
      messages: async () => ({ data: [] }),
      prompt: async () => ({ data: {} }),
    },
    tool: { ids: async () => ({ data: [] }) },
    ...overrides,
  }
}

describe("V1 provider credential resolver", () => {
  test("reads key and baseURL from config.providers", async () => {
    const client = v1Client({
      config: {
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
      },
    })
    const resolver = createV1ProviderCredentialResolver({ client, directory: "/workspace" })
    expect(await resolver("acme")).toEqual({
      apiKey: "provider-key",
      baseURL: "https://provider.internal/api",
    })
  })

  test("falls back to config.get provider options", async () => {
    const client = v1Client({
      config: {
        providers: async () => ({ data: { providers: [] } }),
        get: async () => ({
          data: {
            provider: {
              acme: { options: { apiKey: "config-key", baseURL: "https://config.internal/api" } },
            },
          },
        }),
      },
    })
    const resolver = createV1ProviderCredentialResolver({ client, directory: "/workspace" })
    expect(await resolver("acme")).toEqual({
      apiKey: "config-key",
      baseURL: "https://config.internal/api",
    })
  })

  test("returns a raw {env:VAR} value unchanged", async () => {
    const client = v1Client({
      config: {
        providers: async () => ({
          data: { providers: [{ id: "acme", options: { apiKey: "{env:ACME_KEY}" } }] },
        }),
      },
    })
    const resolver = createV1ProviderCredentialResolver({ client, directory: "/workspace" })
    expect(await resolver("acme")).toEqual({ apiKey: "{env:ACME_KEY}" })
  })

  test("uses the captured config hook value", async () => {
    const client = v1Client()
    const resolver = createV1ProviderCredentialResolver({
      client,
      directory: "/workspace",
      capturedConfig: () => ({
        provider: { acme: { options: { apiKey: "captured-key" } } },
      }),
    })
    expect(await resolver("acme")).toEqual({ apiKey: "captured-key" })
  })

  test("returns undefined when the provider is missing", async () => {
    const client = v1Client({
      config: {
        providers: async () => ({ data: { providers: [] } }),
        get: async () => ({ data: { provider: {} } }),
      },
    })
    const resolver = createV1ProviderCredentialResolver({ client, directory: "/workspace" })
    expect(await resolver("acme")).toBeUndefined()
  })

  test("returns undefined when the surfaces throw", async () => {
    const client = v1Client({
      config: {
        providers: async () => {
          throw new Error("boom")
        },
        get: async () => {
          throw new Error("boom")
        },
      },
    })
    const resolver = createV1ProviderCredentialResolver({ client, directory: "/workspace" })
    expect(await resolver("acme")).toBeUndefined()
  })
})

describe("V2 provider credential resolver", () => {
  test("reads settings.apiKey and settings.baseURL", async () => {
    const resolver = createV2ProviderCredentialResolver({
      provider: {
        get: async () => ({
          data: { settings: { apiKey: "v2-key", baseURL: "https://v2.internal/api" } },
        }),
      },
    })
    expect(await resolver("acme")).toEqual({
      apiKey: "v2-key",
      baseURL: "https://v2.internal/api",
    })
  })

  test("returns a raw {env:VAR} value unchanged", async () => {
    const resolver = createV2ProviderCredentialResolver({
      provider: {
        get: async () => ({ data: { settings: { apiKey: "{env:ACME_KEY}" } } }),
      },
    })
    expect(await resolver("acme")).toEqual({ apiKey: "{env:ACME_KEY}" })
  })

  test("returns undefined when the provider is not found", async () => {
    const resolver = createV2ProviderCredentialResolver({
      provider: { get: async () => ({ data: {} }) },
    })
    expect(await resolver("acme")).toBeUndefined()
  })

  test("returns undefined when provider.get throws", async () => {
    const resolver = createV2ProviderCredentialResolver({
      provider: {
        get: async () => {
          throw new Error("boom")
        },
      },
    })
    expect(await resolver("acme")).toBeUndefined()
  })

  test("returns undefined when the provider surface is absent", async () => {
    const resolver = createV2ProviderCredentialResolver({})
    expect(await resolver("acme")).toBeUndefined()
  })
})
