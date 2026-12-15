import type { ProviderCredentialResolver, ProviderCredentials } from "../../types.ts"
import type { OpenCodeClientLike } from "../types.ts"

interface V1ProviderCredentialResolverInput {
  client: OpenCodeClientLike
  directory: string
  /** Config captured from the V1 `config` hook, when the host invoked it. */
  capturedConfig?: () => unknown
}

/** Pull credentials out of a provider entry. V1's live provider list carries a
 *  resolved `key`; raw config provider entries carry `options.apiKey`. */
function extractCredentials(entry: unknown): ProviderCredentials | undefined {
  if (typeof entry !== "object" || entry === null) return undefined
  const record = entry as Record<string, unknown>
  const options =
    typeof record.options === "object" && record.options !== null
      ? (record.options as Record<string, unknown>)
      : {}
  const apiKey =
    typeof record.key === "string" && record.key.length > 0
      ? record.key
      : typeof options.apiKey === "string" && options.apiKey.length > 0
        ? options.apiKey
        : undefined
  const baseURL =
    typeof options.baseURL === "string" && options.baseURL.length > 0 ? options.baseURL : undefined
  if (apiKey === undefined && baseURL === undefined) return undefined
  return {
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(baseURL === undefined ? {} : { baseURL }),
  }
}

function providerEntryFromConfig(config: unknown, providerID: string): unknown {
  if (typeof config !== "object" || config === null) return undefined
  const providerMap = (config as Record<string, unknown>).provider
  if (typeof providerMap !== "object" || providerMap === null) return undefined
  return (providerMap as Record<string, unknown>)[providerID]
}

/**
 * Resolve a provider's credentials from the V1 host. Tries the live provider
 * list (`config.providers`), then the raw config (`config.get`), then the
 * config captured by the plugin's `config` hook. Every call is best-effort: a
 * missing or throwing surface yields `undefined` so the caller falls back to
 * `apiKeyEnv` or fails closed.
 */
export function createV1ProviderCredentialResolver(
  input: V1ProviderCredentialResolverInput,
): ProviderCredentialResolver {
  const { client, directory } = input
  return async (providerID: string): Promise<ProviderCredentials | undefined> => {
    try {
      const response = await client.config?.providers?.({ query: { directory } })
      const providers = (response?.data as { providers?: unknown } | undefined)?.providers
      if (Array.isArray(providers)) {
        const entry = providers.find(
          (candidate) =>
            typeof candidate === "object" &&
            candidate !== null &&
            (candidate as Record<string, unknown>).id === providerID,
        )
        const credentials = extractCredentials(entry)
        if (credentials !== undefined) return credentials
      }
    } catch {
      // Fall through to the next surface.
    }

    try {
      const response = await client.config?.get?.({ query: { directory } })
      const credentials = extractCredentials(providerEntryFromConfig(response?.data, providerID))
      if (credentials !== undefined) return credentials
    } catch {
      // Fall through to the captured config.
    }

    try {
      const credentials = extractCredentials(
        providerEntryFromConfig(input.capturedConfig?.(), providerID),
      )
      if (credentials !== undefined) return credentials
    } catch {
      // Best effort; no credentials available.
    }

    return undefined
  }
}
