// The alias port's types in a file that imports nothing, so the remote module's public types (remote/types.ts) can name
// AliasRegistry without reaching ports.ts and, through it, the device service's runtime. ports.ts re-exports them.

export type AliasHolder = { readonly session_id: string; readonly device: string }

export type AliasErrorCode = "alias_taken" | "alias_invalid" | "alias_not_found" | "alias_registry_unavailable"

export type AliasError = {
  readonly code: AliasErrorCode
  readonly message: string
  readonly details?: { readonly holder?: AliasHolder; readonly reason?: string }
}

export type AliasResult<T> =
  { readonly kind: "ok"; readonly value: T } | { readonly kind: "error"; readonly error: AliasError }

/** Frozen port v1 (`o8/alias-port.v1.ts`): the account service's alias registry implements exactly this. */
export type AliasRegistry = {
  readonly claim: (input: {
    readonly alias: string
    readonly holder: AliasHolder
    readonly idempotency_key: string
  }) => Promise<AliasResult<{ readonly alias: string; readonly holder: AliasHolder }>>
  readonly rename: (input: {
    readonly session_id: string
    readonly from: string
    readonly to: string
    readonly idempotency_key: string
  }) => Promise<AliasResult<{ readonly alias: string; readonly holder: AliasHolder }>>
  readonly release: (input: {
    readonly session_id: string
    readonly alias: string
  }) => Promise<AliasResult<{ readonly released: boolean }>>
  readonly resolve: (alias: string) => Promise<AliasResult<AliasHolder>>
  readonly aliasesOf: (sessionIds: readonly string[]) => Promise<AliasResult<ReadonlyMap<string, string>>>
  /**
   * Moves an alias to another session in one transaction (account service contract 1.47.0, #13923). With
   * `expected_from` only that holder's alias moves (another holder is alias_taken); without it a free alias is claimed.
   * A registry without it cannot move a held alias.
   */
  readonly transfer?: (input: {
    readonly alias: string
    readonly to: AliasHolder
    readonly expected_from?: string
    readonly idempotency_key: string
  }) => Promise<AliasResult<{ readonly alias: string; readonly holder: AliasHolder }>>
}
