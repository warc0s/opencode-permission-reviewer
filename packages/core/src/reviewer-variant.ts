import { DEFAULT_CONFIG } from "./config.ts"

/** Picks the reviewer variant to request from the host catalog. The built-in
 *  default is only a preference: models that do not offer it run with their
 *  own default instead of failing every review. An explicitly configured
 *  variant the model does not offer still fails closed. */
export function selectVariant(configured: string, available: string[]): string | undefined {
  if (!configured || available.includes(configured)) return configured || undefined
  if (configured === DEFAULT_CONFIG.variant) return undefined
  throw new Error(
    `Reviewer variant "${configured}" is unavailable` +
      (available.length > 0
        ? ` (model offers: ${available.join(", ")})`
        : " (model has no variants)"),
  )
}
