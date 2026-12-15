import type { ProviderCredentialResolver, ProviderCredentials } from "../../types.ts"

/** The subset of the V2 plugin context this resolver needs. */
interface V2ProviderContext {
  provider?: {
    get?: (input: { providerID: string }) => Promise<{ data?: unknown } | undefined> | undefined
  }
}

/**
 * Resolve a provider's credentials from the V2 host's provider metadata.
 *
 * Limitation: V2 credential-store keys created through `/connect` are not
 * exposed through `provider.get`; only provider `settings.apiKey` / `settings.baseURL`
 * are visible. When the provider config carries no key, the caller falls back to
 * `systemOneProvider.apiKeyEnv` or fails closed.
 */
export function createV2ProviderCredentialResolver(
  context: V2ProviderContext,
): ProviderCredentialResolver {
  return async (providerID: string): Promise<ProviderCredentials | undefined> => {
    try {
      const result = await context.provider?.get?.({ providerID })
      const data = result?.data
      if (typeof data !== "object" || data === null) return undefined
      const settings = (data as Record<string, unknown>).settings
      if (typeof settings !== "object" || settings === null) return undefined
      const record = settings as Record<string, unknown>
      const apiKey =
        typeof record.apiKey === "string" && record.apiKey.length > 0 ? record.apiKey : undefined
      const baseURL =
        typeof record.baseURL === "string" && record.baseURL.length > 0 ? record.baseURL : undefined
      if (apiKey === undefined && baseURL === undefined) return undefined
      return {
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(baseURL === undefined ? {} : { baseURL }),
      }
    } catch {
      return undefined
    }
  }
}
