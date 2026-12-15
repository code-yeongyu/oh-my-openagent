import type { OAuthFetch } from "./authorization-server-metadata"
import type { ClientCredentials } from "./dcr"
import type { OAuthTokenData } from "./storage"

const TOKEN_REQUEST_TIMEOUT_MS = 15_000

export class McpOAuthTokenError extends Error {
  constructor(
    readonly status: number,
    readonly oauthError: string | undefined,
    detail: string,
  ) {
    super(`Token exchange failed: ${detail}`)
    this.name = "McpOAuthTokenError"
  }
}

async function parseTokenResponse(tokenResponse: Response): Promise<Record<string, unknown>> {
  if (!tokenResponse.ok) {
    let errorDetail = `${tokenResponse.status}`
    let oauthError: string | undefined
    try {
      const body = (await tokenResponse.json()) as Record<string, unknown>
      if (typeof body["error"] === "string") {
        oauthError = body["error"]
        errorDetail = `${tokenResponse.status} ${oauthError}`
        if (body["error_description"]) {
          errorDetail += `: ${body["error_description"]}`
        }
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error
    }
    throw new McpOAuthTokenError(tokenResponse.status, oauthError, errorDetail)
  }

  return (await tokenResponse.json()) as Record<string, unknown>
}

/** POSTs a token request, bounded so a silent server cannot hold the refresh lock past its stale window. */
export async function requestToken(
  tokenEndpoint: string,
  params: Record<string, string>,
  fetchImpl: OAuthFetch,
): Promise<Record<string, unknown>> {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error(`Token request timed out after ${TOKEN_REQUEST_TIMEOUT_MS} ms`)),
    TOKEN_REQUEST_TIMEOUT_MS,
  )
  try {
    const response = await fetchImpl(tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
      signal: controller.signal,
    })
    return await parseTokenResponse(response)
  } finally {
    clearTimeout(timer)
  }
}

export function buildOAuthTokenData(
  tokenData: Record<string, unknown>,
  clientInfo: ClientCredentials,
  previous: { refreshToken?: string; scope?: string } = {},
): OAuthTokenData {
  const accessToken = tokenData["access_token"]
  if (typeof accessToken !== "string") {
    throw new Error("Token response missing access_token")
  }

  return {
    ...(clientInfo.issuer ? { issuer: clientInfo.issuer } : {}),
    accessToken,
    refreshToken: typeof tokenData["refresh_token"] === "string" ? tokenData["refresh_token"] : previous.refreshToken,
    // RFC 6749 section 5.1: an omitted scope is the scope that was requested.
    ...(typeof tokenData["scope"] === "string"
      ? { scope: tokenData["scope"] }
      : previous.scope !== undefined
        ? { scope: previous.scope }
        : {}),
    expiresAt:
      typeof tokenData["expires_in"] === "number" ? Math.floor(Date.now() / 1000) + tokenData["expires_in"] : undefined,
    clientInfo: {
      ...(clientInfo.issuer ? { issuer: clientInfo.issuer } : {}),
      clientId: clientInfo.clientId,
      ...(clientInfo.clientSecret ? { clientSecret: clientInfo.clientSecret } : {}),
    },
  }
}

export function isTokenExpired(tokenData: OAuthTokenData, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  return tokenData.expiresAt != null && tokenData.expiresAt < nowSeconds
}
