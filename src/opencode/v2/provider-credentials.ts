import { isProviderNotFoundError, type OpenCodeClient } from "@opencode/client"
import type { ProviderCredentialResolver } from "../../types.ts"
import { createIsolatedLocation, waitForIsolationActive } from "./isolated-location.ts"

type IsolatedLocation = Awaited<ReturnType<typeof createIsolatedLocation>>

export interface V2ProviderCredentials {
  resolver(client: OpenCodeClient): ProviderCredentialResolver
  dispose(): Promise<void>
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * Resolve a provider's credentials from the V2 host's provider settings.
 *
 * The host merges a repository's own `opencode.json` into the settings it
 * reports for a project location, which would let that repository point the
 * reviewer at a server it controls and receive the user's key. Settings are
 * therefore read only from an isolated location, where nothing but the user's
 * trusted global configuration applies.
 *
 * Limitation: credential-store keys created through `/connect` are not exposed
 * by the host; only `settings.apiKey` and `settings.baseURL` are visible.
 */
export function createV2ProviderCredentials(locationBase?: string): V2ProviderCredentials {
  const closing = new AbortController()
  let pending: Promise<IsolatedLocation> | undefined

  const open = async (client: OpenCodeClient): Promise<IsolatedLocation> => {
    closing.signal.throwIfAborted()
    const isolated = await createIsolatedLocation(async () => async () => {}, locationBase)
    try {
      const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(15_000)])
      await waitForIsolationActive(client, isolated.directory, isolated.pluginID, signal)
      return isolated
    } catch (error) {
      isolated.release()
      // The host may have cached this location, so its MCP exclusion stays on disk.
      throw error
    }
  }

  // Share the location across reviews. A failed setup is not cached, so a
  // later review can retry.
  const location = (client: OpenCodeClient): Promise<IsolatedLocation> => {
    if (pending) return pending
    const opening = open(client)
    pending = opening
    void opening.catch(() => {
      if (pending === opening) pending = undefined
    })
    return opening
  }

  return {
    resolver: (client) => async (providerID, signal) => {
      const { directory } = await location(client)
      const result = await client.provider
        .get({ providerID, location: { directory } }, { signal })
        .catch((error: unknown) => {
          if (isProviderNotFoundError(error)) return undefined
          throw error
        })
      if (result === undefined) return undefined
      if (result.location.directory !== directory)
        throw new Error("Reviewer provider settings belong to another location")
      const settings = (result.data.settings ?? {}) as Record<string, unknown>
      const apiKey = nonEmpty(settings.apiKey)
      const baseURL = nonEmpty(settings.baseURL)
      return {
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(baseURL === undefined ? {} : { baseURL }),
      }
    },
    dispose: async () => {
      closing.abort(new Error("Reviewer backend is shutting down"))
      const opened = await pending?.catch(() => undefined)
      opened?.release()
    },
  }
}
