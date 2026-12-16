import type { ProviderCredentialResolver, ProviderCredentials } from "../../types.ts"
import { withTimeout } from "../transport.ts"
import type { OpenCodeClientLike } from "../types.ts"

interface V1ProviderCredentialInput {
  client: OpenCodeClientLike
  /** The reviewer's isolated directory, never the project's. */
  isolatedDirectory: () => Promise<string | undefined>
  timeoutMs: number
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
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
  const apiKey = nonEmpty(record.key) ?? nonEmpty(options.apiKey)
  const baseURL = nonEmpty(options.baseURL)
  if (apiKey === undefined && baseURL === undefined) return undefined
  return {
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(baseURL === undefined ? {} : { baseURL }),
  }
}

function providerEntryFromConfig(config: unknown, providerID: string): unknown {
  if (typeof config !== "object" || config === null) return undefined
  const providers = (config as Record<string, unknown>).provider
  if (typeof providers !== "object" || providers === null) return undefined
  return Object.hasOwn(providers, providerID)
    ? (providers as Record<string, unknown>)[providerID]
    : undefined
}

/**
 * Resolve a provider's credentials from the V1 host: the live provider list
 * first, then the raw config for a provider the host does not list.
 *
 * Both are asked about the reviewer's isolated directory. The host merges a
 * repository's own `opencode.json` into the answer for a project directory,
 * which would let that repository point the reviewer at a server it controls
 * and receive the user's key. Without the isolated directory the lookup fails.
 */
export function createV1ProviderCredentialResolver(
  input: V1ProviderCredentialInput,
): ProviderCredentialResolver {
  const { client, isolatedDirectory, timeoutMs } = input
  return async (providerID, signal) => {
    const directory = await isolatedDirectory()
    if (directory === undefined) throw new Error("reviewer isolation unavailable")
    const options = { query: { directory }, signal }

    try {
      const response = await withTimeout(
        Promise.resolve(client.config?.providers?.(options)),
        timeoutMs,
      )
      const providers = (response?.data as { providers?: unknown } | undefined)?.providers
      if (Array.isArray(providers)) {
        const credentials = extractCredentials(
          providers.find((candidate) => (candidate as { id?: unknown } | null)?.id === providerID),
        )
        if (credentials !== undefined) return credentials
      }
    } catch {
      // Fall through to the raw config.
    }

    try {
      const response = await withTimeout(Promise.resolve(client.config?.get?.(options)), timeoutMs)
      return extractCredentials(providerEntryFromConfig(response?.data, providerID))
    } catch {
      return undefined
    }
  }
}
