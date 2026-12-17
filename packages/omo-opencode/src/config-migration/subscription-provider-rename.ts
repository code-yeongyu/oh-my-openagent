import type { ConfigMigrationTransformResult } from "./transform-types"

export const SUBSCRIPTION_PROVIDER_RENAME_MIGRATION_ID = "2026-09-subscription-provider-rename"

/**
 * Legacy subscription provider ids and the canonical id each became.
 *
 * The metered API-key lanes `openai` and `anthropic` are deliberately absent:
 * they were never renamed, and mapping them here would silently move a user
 * off the lane they are paying per-token for.
 */
const LEGACY_PROVIDER_IDS: Readonly<Record<string, string>> = Object.freeze({
  "claude-sdk-oauth": "anthropic-subscription",
  "openai-codex": "chatgpt-subscription",
})

/**
 * This migration is COSMETIC CONVERGENCE ONLY. Correctness already comes from
 * the engine normalizing legacy ids on read, so a config this never touches
 * still resolves. It therefore rewrites provider-bearing VALUES and nothing
 * else: unknown keys, custom categories and user comments are carried through
 * untouched, and a value it does not recognise is returned as-is.
 */
type Rename = { readonly from: string; readonly renamed: string; readonly to: string }

/** Renames a bare legacy provider id or the provider part of `<provider>/<model>`; the model part stays verbatim. */
function renameProvider(value: string): Rename | undefined {
  const providerSeparator = value.indexOf("/")
  const from = providerSeparator > 0 ? value.slice(0, providerSeparator) : value
  if (!Object.hasOwn(LEGACY_PROVIDER_IDS, from)) return undefined
  const to = LEGACY_PROVIDER_IDS[from]
  return { from, renamed: providerSeparator > 0 ? `${to}${value.slice(providerSeparator)}` : to, to }
}

/** `from` and `to` are provider ids from the fixed table, never the rest of a user string (#10975). */
type Rewrite = { readonly path: string; readonly from: string; readonly to: string }

function rewriteValue(value: unknown, path: string, rewrites: Rewrite[]): unknown {
  if (typeof value === "string") {
    const rename = renameProvider(value)
    if (rename === undefined) return value
    rewrites.push({ from: rename.from, path, to: rename.to })
    return rename.renamed
  }
  if (Array.isArray(value)) return value.map((entry, index) => rewriteValue(entry, `${path}[${index}]`, rewrites))
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => {
        const rename = renameProvider(key)
        const nextKey = rename?.renamed ?? key
        if (rename !== undefined) rewrites.push({ from: rename.from, path: `${path}.${key}`, to: rename.to })
        return [nextKey, rewriteValue(entry, `${path}.${nextKey}`, rewrites)]
      }),
    )
  }
  return value
}

export function hasLegacySubscriptionProviderIds(document: unknown): boolean {
  const rewrites: Rewrite[] = []
  rewriteValue(document, "$", rewrites)
  return rewrites.length > 0
}

export function transformSubscriptionProviderRename(document: unknown): ConfigMigrationTransformResult {
  const rewrites: Rewrite[] = []
  const rewritten = rewriteValue(document, "$", rewrites)
  const next =
    rewritten !== null && typeof rewritten === "object" && !Array.isArray(rewritten)
      ? (rewritten as Record<string, unknown>)
      : {}
  return {
    diagnostics: rewrites.map((rewrite) => `${rewrite.path}: ${rewrite.from} renamed to ${rewrite.to}`),
    document: next,
  }
}
