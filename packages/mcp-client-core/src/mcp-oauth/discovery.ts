import type { AuthorizationServerMetadata, OAuthFetch } from "./authorization-server-metadata"
import {
  fetchAuthorizationServerMetadata,
  fetchMetadata,
  globalOAuthFetch,
  readStringList,
} from "./authorization-server-metadata"
import { parseOAuthUrl } from "./oauth-url"
import { selectResourceIndicator } from "./resource-indicator"

export type { OAuthFetch } from "./authorization-server-metadata"

export interface OAuthServerMetadata extends AuthorizationServerMetadata {
  /** RFC 8707 resource indicator sent on authorization, token and refresh requests. */
  resource: string
  /** `scopes_supported` of the protected resource document, when one was found. */
  resourceScopesSupported?: string[]
}

export type OAuthDiscoveryOptions = {
  forceRefresh?: boolean
  /** `resource_metadata` from the server's last 401 `WWW-Authenticate` challenge. */
  resourceMetadataUrl?: string
  fetch?: OAuthFetch
}

type ProtectedResource = {
  authorizationServer: string
  resource?: string
  scopesSupported?: string[]
}

const discoveryCache = new Map<string, OAuthServerMetadata>()
const pendingDiscovery = new Map<string, Promise<OAuthServerMetadata>>()

// RFC 9728: the challenge URL when the server sent one, then the path-inserted
// well-known URL, then the root. Only a 404 moves on to the next candidate.
function protectedResourceUrls(resourceUrl: URL, resourceMetadataUrl: string | undefined): string[] {
  const path = resourceUrl.pathname.replace(/\/+$/, "")
  return [
    ...(resourceMetadataUrl ? [parseOAuthUrl(resourceMetadataUrl, "resource_metadata").toString()] : []),
    ...(path === "" ? [] : [`${resourceUrl.origin}/.well-known/oauth-protected-resource${path}`]),
    `${resourceUrl.origin}/.well-known/oauth-protected-resource`,
  ]
}

async function fetchProtectedResource(
  resourceUrl: URL,
  resourceMetadataUrl: string | undefined,
  fetchImpl: OAuthFetch,
): Promise<ProtectedResource | null> {
  for (const url of protectedResourceUrls(resourceUrl, resourceMetadataUrl)) {
    const response = await fetchMetadata(url, fetchImpl)
    if (!response.ok) {
      if (response.status === 404) continue
      throw new Error(`OAuth protected resource metadata fetch failed (${response.status})`)
    }
    const [authorizationServer] = readStringList(response.json, "authorization_servers") ?? []
    if (!authorizationServer) {
      throw new Error("OAuth protected resource metadata missing authorization_servers")
    }
    const resource = response.json.resource
    return {
      authorizationServer,
      ...(typeof resource === "string" && resource.length > 0 ? { resource } : {}),
      scopesSupported: readStringList(response.json, "scopes_supported"),
    }
  }
  return null
}

async function discover(
  resource: string,
  resourceUrl: URL,
  options: OAuthDiscoveryOptions,
): Promise<OAuthServerMetadata> {
  const fetchImpl = options.fetch ?? globalOAuthFetch
  const protectedResource = await fetchProtectedResource(resourceUrl, options.resourceMetadataUrl, fetchImpl)
  if (!protectedResource) {
    // Servers without protected resource metadata (2025-03-26): the authorization
    // server is the resource origin.
    return {
      ...(await fetchAuthorizationServerMetadata(resourceUrl.origin, fetchImpl)),
      resource: selectResourceIndicator(resource, undefined),
    }
  }
  const selectedResource = selectResourceIndicator(resource, protectedResource.resource)
  return {
    ...(await fetchAuthorizationServerMetadata(protectedResource.authorizationServer, fetchImpl)),
    resource: selectedResource,
    ...(protectedResource.scopesSupported ? { resourceScopesSupported: protectedResource.scopesSupported } : {}),
  }
}

export async function discoverOAuthServerMetadata(
  resource: string,
  options: OAuthDiscoveryOptions = {},
): Promise<OAuthServerMetadata> {
  const resourceUrl = parseOAuthUrl(resource, "Resource server URL")
  const cacheKey = `${resourceUrl.toString()}\n${options.resourceMetadataUrl ?? ""}`

  const cached = discoveryCache.get(cacheKey)
  if (cached && !options.forceRefresh) return cached

  const pending = pendingDiscovery.get(cacheKey)
  if (pending) return pending

  const discoveryPromise = discover(resource, resourceUrl, options)
  pendingDiscovery.set(cacheKey, discoveryPromise)

  try {
    const result = await discoveryPromise
    discoveryCache.set(cacheKey, result)
    return result
  } finally {
    pendingDiscovery.delete(cacheKey)
  }
}

export function resetDiscoveryCache(): void {
  discoveryCache.clear()
  pendingDiscovery.clear()
}
