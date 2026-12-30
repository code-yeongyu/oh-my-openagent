import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js"
import type { ClaudeCodeMcpServer } from "@oh-my-opencode/claude-code-compat-core/claude-code-mcp-loader/types"
import { log } from "../logger"
import { withRefreshMutex } from "../mcp-oauth/refresh-mutex"
import { mergeScopes, parseBearerChallenge } from "../mcp-oauth/step-up"
import type { BearerChallenge } from "../mcp-oauth/step-up"
import type { OAuthTokenData } from "../mcp-oauth/storage"
import { isTokenExpired } from "../mcp-oauth/token-exchange"
import type { OAuthProviderLike, SkillMcpManagerState } from "./types"

type OAuthFetchParams = {
  serverUrl: string
  configuredScopes: readonly string[]
  provider: OAuthProviderLike
  inner?: FetchLike
}

function getOrCreateAuthProvider(
  state: Pick<SkillMcpManagerState, "authProviders" | "createOAuthProvider">,
  serverUrl: string,
  oauth: NonNullable<ClaudeCodeMcpServer["oauth"]>,
): OAuthProviderLike {
  const existing = state.authProviders.get(serverUrl)
  if (existing) return existing
  const provider = state.createOAuthProvider({
    serverUrl,
    ...(oauth.clientId ? { clientId: oauth.clientId } : {}),
    ...(oauth.scopes ? { scopes: oauth.scopes } : {}),
  })
  state.authProviders.set(serverUrl, provider)
  return provider
}

function challengeOf(response: Response): BearerChallenge | null {
  const header = response.headers.get("www-authenticate")
  return header ? parseBearerChallenge(header) : null
}

function withAuthorization(init: RequestInit | undefined, token: OAuthTokenData | null): RequestInit {
  const headers = new Headers(init?.headers)
  if (token) headers.set("Authorization", `Bearer ${token.accessToken}`)
  else headers.delete("Authorization")
  return { ...init, headers }
}

/**
 * Authorizes every request with the provider's current token and answers the
 * server's own 401/403 responses: 401 refreshes (then signs in, with the
 * challenge) and resends once; 403 insufficient_scope signs in again with the
 * merged scopes, once per scope set for this connection, and resends once.
 */
export function createOAuthFetch({
  serverUrl,
  configuredScopes,
  provider,
  inner = (input, init) => fetch(input, init),
}: OAuthFetchParams): FetchLike {
  let grantedScopes = [...configuredScopes]
  const stepUps = new Set<string>()

  async function refreshed(token: OAuthTokenData): Promise<OAuthTokenData | null> {
    const refreshToken = token.refreshToken
    if (!refreshToken) return null
    try {
      return await withRefreshMutex(serverUrl, () => provider.refresh(refreshToken, token.accessToken))
    } catch (error) {
      if (!(error instanceof Error)) throw error
      log("[skill-mcp-oauth] token refresh failed; signing in again", { serverUrl, error: error.name })
      return null
    }
  }

  return async (input, init) => {
    let token = provider.tokens()
    if (token && isTokenExpired(token)) token = (await refreshed(token)) ?? token
    const send = (current: OAuthTokenData | null) => inner(input, withAuthorization(init, current))
    let response = await send(token)
    if (init?.body !== undefined && typeof init.body !== "string") return response

    if (response.status === 401) {
      let challenge = challengeOf(response)
      const renewed = token ? await refreshed(token) : null
      if (renewed) {
        await response.body?.cancel()
        response = await send(renewed)
        if (response.status !== 401) return response
        challenge = challengeOf(response) ?? challenge
      }
      await response.body?.cancel()
      return send(await provider.login(challenge ? { challenge } : {}))
    }

    if (response.status === 403) {
      const challenge = challengeOf(response)
      if (challenge?.error !== "insufficient_scope" || !challenge.scopes) return response
      const stepUpScopes = mergeScopes(grantedScopes, challenge.scopes)
      const stepUpKey = [...stepUpScopes].sort().join(" ")
      if (stepUps.has(stepUpKey)) return response
      stepUps.add(stepUpKey)
      grantedScopes = stepUpScopes
      await response.body?.cancel()
      return send(await provider.login({ challenge, stepUpScopes }))
    }

    return response
  }
}

export function createServerOAuthFetch(
  state: Pick<SkillMcpManagerState, "authProviders" | "createOAuthProvider">,
  config: ClaudeCodeMcpServer,
): FetchLike | undefined {
  if (!config.oauth || !config.url) return undefined
  return createOAuthFetch({
    serverUrl: config.url,
    configuredScopes: config.oauth.scopes ?? [],
    provider: getOrCreateAuthProvider(state, config.url, config.oauth),
  })
}
