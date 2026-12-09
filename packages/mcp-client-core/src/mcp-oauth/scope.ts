export type ScopeSelectionInput = {
  /** Scope of the stored token; kept when a step-up widens it. */
  grantedScopes?: readonly string[]
  stepUpScopes?: readonly string[]
  challengeScopes?: readonly string[]
  configuredScopes?: readonly string[]
  resourceScopesSupported?: readonly string[]
  authorizationServerScopesSupported?: readonly string[]
}

export type ScopeSelection = {
  /** Empty means the authorization request carries no `scope` parameter. */
  scopes: string[]
  /** `offline_access` was appended, so the request also asks for `prompt=consent`. */
  offlineAccess: boolean
}

function nonEmpty(scopes: readonly string[] | undefined): readonly string[] {
  return scopes?.filter((scope) => scope.length > 0) ?? []
}

function union(...lists: (readonly string[] | undefined)[]): string[] {
  return [...new Set(lists.flatMap((list) => nonEmpty(list)))]
}

/**
 * MCP scope selection strategy: a pending step-up widens everything it knows,
 * a challenge scope beats configuration, configuration beats the protected
 * resource's `scopes_supported`, and otherwise no scope is requested. omo always
 * registers for the refresh_token grant, so `offline_access` is added whenever
 * the authorization server offers it and some scope is requested.
 */
export function selectAuthorizationScopes(input: ScopeSelectionInput): ScopeSelection {
  const scopes =
    nonEmpty(input.stepUpScopes).length > 0
      ? union(input.grantedScopes, input.stepUpScopes, input.challengeScopes, input.configuredScopes)
      : nonEmpty(input.challengeScopes).length > 0
        ? union(input.challengeScopes, input.configuredScopes)
        : nonEmpty(input.configuredScopes).length > 0
          ? union(input.configuredScopes)
          : union(input.resourceScopesSupported)
  const offlineAccess =
    scopes.length > 0 &&
    !scopes.includes("offline_access") &&
    nonEmpty(input.authorizationServerScopesSupported).includes("offline_access")
  return { scopes: offlineAccess ? [...scopes, "offline_access"] : scopes, offlineAccess }
}
