import type { OAuthTokenData } from "./storage"
import { deleteToken, getMcpOauthStoragePath, loadToken, saveToken } from "./storage"
import { PLUGIN_NAME } from "../plugin-identity"
import { globalOAuthFetch } from "./authorization-server-metadata"
import { discoverOAuthServerMetadata } from "./discovery"
import type { OAuthFetch, OAuthServerMetadata } from "./discovery"
import { getOrRegisterClient } from "./dcr"
import type { ClientCredentials, ClientRegistrationStorage } from "./dcr"
import { findAvailablePort } from "./callback-server"
import {
  assertPkceS256Supported,
  buildAuthorizationUrl,
  generateCodeChallenge,
  generateCodeVerifier,
  runAuthorizationCodeRedirect,
} from "./oauth-authorization-flow"
import { withTokenFileLock } from "./refresh-lock"
import { selectAuthorizationScopes } from "./scope"
import type { ScopeSelection } from "./scope"
import type { BearerChallenge } from "./step-up"
import { buildOAuthTokenData, isTokenExpired, McpOAuthTokenError, requestToken } from "./token-exchange"

export type McpOAuthProviderOptions = {
  serverUrl: string
  clientId?: string
  scopes?: string[]
  /** Client ID Metadata Document URL; unset until the product hosts one. */
  clientMetadataUrl?: string
  fetch?: OAuthFetch
  openBrowser?: (url: string) => void
}

export type McpOAuthLoginRequest = {
  /** The server's last Bearer challenge (401, or 403 insufficient_scope). */
  challenge?: BearerChallenge
  /** Scope set for a step-up re-authorization after insufficient_scope. */
  stepUpScopes?: string[]
}

export class McpOAuthProvider {
  private readonly serverUrl: string
  private readonly configClientId: string | undefined
  private readonly scopes: string[]
  private readonly clientMetadataUrl: string | undefined
  private readonly fetchImpl: OAuthFetch
  private readonly openBrowser: ((url: string) => void) | undefined
  private storedCodeVerifier: string | null = null
  private storedClientInfo: ClientCredentials | null = null
  private callbackPort: number | null = null
  private issuer: string | undefined

  constructor(options: McpOAuthProviderOptions) {
    this.serverUrl = options.serverUrl
    this.configClientId = options.clientId
    this.scopes = options.scopes ?? []
    this.clientMetadataUrl = options.clientMetadataUrl
    this.fetchImpl = options.fetch ?? globalOAuthFetch
    this.openBrowser = options.openBrowser
  }

  tokens(): OAuthTokenData | null {
    return loadToken(this.serverUrl, this.serverUrl)
  }

  saveTokens(tokenData: OAuthTokenData): boolean {
    const issuer = tokenData.issuer ?? this.issuer
    return saveToken(
      this.serverUrl,
      this.serverUrl,
      issuer
        ? {
            ...tokenData,
            issuer,
            ...(tokenData.clientInfo
              ? { clientInfo: { ...tokenData.clientInfo, issuer: tokenData.clientInfo.issuer ?? issuer } }
              : {}),
          }
        : tokenData,
    )
  }

  private bindIssuer(issuer: string): boolean {
    const token = this.tokens()
    const stamps = [token?.issuer, token?.clientInfo?.issuer, this.storedClientInfo?.issuer, this.issuer]
    const changed = stamps.some((stamp) => stamp !== undefined && stamp !== issuer)
    if (changed) {
      this.storedClientInfo = null
      this.storedCodeVerifier = null
      if (!deleteToken(this.serverUrl, this.serverUrl)) {
        throw new Error("Unable to discard credentials for the previous OAuth issuer")
      }
    }
    this.issuer = issuer
    if (!changed && token && !this.saveTokens(token)) {
      throw new Error("Unable to stamp stored OAuth credentials with their issuer")
    }
    const clientInfo = this.clientInformation()
    if (clientInfo) this.storedClientInfo = { ...clientInfo, issuer }
    return changed
  }

  clientInformation(): ClientCredentials | null {
    if (this.storedClientInfo) return this.storedClientInfo
    const tokenData = this.tokens()
    if (tokenData?.clientInfo) {
      this.storedClientInfo = tokenData.clientInfo
      return this.storedClientInfo
    }
    return null
  }

  redirectUrl(): string {
    return `http://127.0.0.1:${this.callbackPort ?? 19877}/callback`
  }

  saveCodeVerifier(verifier: string): void {
    this.storedCodeVerifier = verifier
  }

  codeVerifier(): string | null {
    return this.storedCodeVerifier
  }

  async redirectToAuthorization(
    metadata: OAuthServerMetadata,
    selection: ScopeSelection = { scopes: this.scopes, offlineAccess: false },
  ): Promise<{ code: string }> {
    const clientInfo = this.clientInformation()
    if (!clientInfo) {
      throw new Error("No client information available. Run login() or register a client first.")
    }

    if (this.callbackPort === null) {
      this.callbackPort = await findAvailablePort()
    }

    const result = await runAuthorizationCodeRedirect({
      issuer: metadata.issuer,
      authorizationResponseIssParameterSupported: metadata.authorizationResponseIssParameterSupported,
      authorizationEndpoint: metadata.authorizationEndpoint,
      callbackPort: this.callbackPort,
      clientId: clientInfo.clientId,
      redirectUri: this.redirectUrl(),
      scopes: selection.scopes,
      resource: metadata.resource,
      ...(selection.offlineAccess ? { prompt: "consent" } : {}),
      ...(this.openBrowser ? { openBrowser: this.openBrowser } : {}),
    })

    this.saveCodeVerifier(result.verifier)
    return { code: result.code }
  }

  async login(request: McpOAuthLoginRequest = {}): Promise<OAuthTokenData> {
    const metadata = await discoverOAuthServerMetadata(this.serverUrl, {
      forceRefresh: true,
      fetch: this.fetchImpl,
      ...(request.challenge?.resourceMetadataUrl ? { resourceMetadataUrl: request.challenge.resourceMetadataUrl } : {}),
    })
    assertPkceS256Supported(metadata)
    this.bindIssuer(metadata.issuer)
    if (this.callbackPort === null) this.callbackPort = await findAvailablePort()

    const clientRegistrationStorage: ClientRegistrationStorage = {
      getClientRegistration: () => this.storedClientInfo,
      setClientRegistration: (_serverIdentifier: string, credentials: ClientCredentials) => {
        this.storedClientInfo = { ...credentials, issuer: metadata.issuer }
      },
    }

    const clientInfo = await getOrRegisterClient({
      ...(metadata.registrationEndpoint ? { registrationEndpoint: metadata.registrationEndpoint } : {}),
      serverIdentifier: metadata.issuer,
      clientName: PLUGIN_NAME,
      redirectUris: [this.redirectUrl()],
      tokenEndpointAuthMethod: "none",
      ...(this.configClientId ? { clientId: this.configClientId } : {}),
      ...(this.clientMetadataUrl ? { clientMetadataUrl: this.clientMetadataUrl } : {}),
      clientIdMetadataDocumentSupported: metadata.clientIdMetadataDocumentSupported === true,
      storage: clientRegistrationStorage,
      fetch: this.fetchImpl,
    })

    if (!clientInfo) {
      throw new Error(
        "No OAuth client id: configure oauth.clientId, because the authorization server offers no dynamic client registration.",
      )
    }

    this.storedClientInfo = { ...clientInfo, issuer: metadata.issuer }

    const selection = selectAuthorizationScopes({
      grantedScopes: this.tokens()?.scope?.split(" "),
      stepUpScopes: request.stepUpScopes,
      challengeScopes: request.challenge?.scopes,
      configuredScopes: this.scopes,
      resourceScopesSupported: metadata.resourceScopesSupported,
      authorizationServerScopesSupported: metadata.scopesSupported,
    })
    const { code } = await this.redirectToAuthorization(metadata, selection)
    const verifier = this.codeVerifier()
    if (!verifier) {
      throw new Error("Code verifier not found")
    }

    const tokenData = await requestToken(
      metadata.tokenEndpoint,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: this.redirectUrl(),
        client_id: clientInfo.clientId,
        code_verifier: verifier,
        resource: metadata.resource,
      },
      this.fetchImpl,
    )
    const oauthTokenData = buildOAuthTokenData(
      tokenData,
      { ...clientInfo, issuer: metadata.issuer },
      selection.scopes.length > 0 ? { scope: selection.scopes.join(" ") } : {},
    )

    this.saveTokens(oauthTokenData)
    return oauthTokenData
  }

  /**
   * Refreshes under the cross-process token lock. Another process may already
   * have spent `refreshToken`: the stored tokens are re-read inside the lock and
   * returned when they are newer than what the caller holds.
   */
  async refresh(refreshToken: string, rejectedAccessToken?: string): Promise<OAuthTokenData> {
    return withTokenFileLock(getMcpOauthStoragePath(this.serverUrl, this.serverUrl), async () => {
      const metadata = await discoverOAuthServerMetadata(this.serverUrl, { forceRefresh: true, fetch: this.fetchImpl })
      if (this.bindIssuer(metadata.issuer)) return this.login()
      const newer = this.newerStoredTokens(refreshToken, rejectedAccessToken)
      if (newer) return newer
      try {
        return await this.refreshLocked(metadata, refreshToken)
      } catch (error) {
        const raced =
          error instanceof McpOAuthTokenError && error.oauthError === "invalid_grant"
            ? this.newerStoredTokens(refreshToken, rejectedAccessToken)
            : null
        if (raced) return raced
        throw error
      }
    })
  }

  private newerStoredTokens(refreshToken: string, rejectedAccessToken: string | undefined): OAuthTokenData | null {
    const stored = this.tokens()
    if (!stored) return null
    if (stored.refreshToken !== undefined && stored.refreshToken !== refreshToken) return stored
    if (rejectedAccessToken !== undefined && stored.accessToken !== rejectedAccessToken && !isTokenExpired(stored)) {
      return stored
    }
    return null
  }

  private async refreshLocked(metadata: OAuthServerMetadata, refreshToken: string): Promise<OAuthTokenData> {
    const clientInfo = this.clientInformation()
    const clientId = clientInfo?.clientId ?? this.configClientId
    if (!clientId) {
      throw new Error("No client information available. Run login() or register a client first.")
    }

    const tokenData = await requestToken(
      metadata.tokenEndpoint,
      {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
        ...(clientInfo?.clientSecret ? { client_secret: clientInfo.clientSecret } : {}),
        resource: metadata.resource,
      },
      this.fetchImpl,
    )
    const oauthTokenData = buildOAuthTokenData(
      tokenData,
      {
        clientId,
        issuer: metadata.issuer,
        ...(clientInfo?.clientSecret ? { clientSecret: clientInfo.clientSecret } : {}),
      },
      { refreshToken, scope: this.tokens()?.scope },
    )

    this.saveTokens(oauthTokenData)
    return oauthTokenData
  }
}

export { generateCodeVerifier, generateCodeChallenge, buildAuthorizationUrl }
