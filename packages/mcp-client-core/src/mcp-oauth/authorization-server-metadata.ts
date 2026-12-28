import { parseOAuthUrl } from "./oauth-url"

export type OAuthFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

export const globalOAuthFetch: OAuthFetch = (input, init) => fetch(input, init)

export interface AuthorizationServerMetadata {
  issuer: string
  authorizationResponseIssParameterSupported?: boolean
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
  codeChallengeMethodsSupported?: string[]
  scopesSupported?: string[]
  clientIdMetadataDocumentSupported?: boolean
  tokenEndpointAuthMethodsSupported?: string[]
}

export type MetadataResponse = { ok: true; json: Record<string, unknown> } | { ok: false; status: number }

export async function fetchMetadata(url: string, fetchImpl: OAuthFetch): Promise<MetadataResponse> {
  const response = await fetchImpl(url, { headers: { accept: "application/json" } })
  if (!response.ok) return { ok: false, status: response.status }
  const json: unknown = await response.json().catch(() => null)
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("OAuth metadata response is not valid JSON")
  }
  return { ok: true, json: json as Record<string, unknown> }
}

function readStringField(source: Record<string, unknown>, field: string): string {
  const value = source[field]
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`OAuth metadata missing ${field}`)
  }
  return value
}

export function readStringList(source: Record<string, unknown>, field: string): string[] | undefined {
  const value = source[field]
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
}

function parseMetadataFields(json: Record<string, unknown>, expectedIssuer: string): AuthorizationServerMetadata {
  const issuer = readStringField(json, "issuer")
  parseOAuthUrl(issuer, "issuer")
  if (issuer !== expectedIssuer) {
    throw new Error("OAuth metadata issuer mismatch")
  }
  const registrationEndpoint = json.registration_endpoint
  return {
    issuer,
    ...(json.authorization_response_iss_parameter_supported === true
      ? { authorizationResponseIssParameterSupported: true }
      : {}),
    authorizationEndpoint: parseOAuthUrl(
      readStringField(json, "authorization_endpoint"),
      "authorization_endpoint",
    ).toString(),
    tokenEndpoint: parseOAuthUrl(readStringField(json, "token_endpoint"), "token_endpoint").toString(),
    ...(typeof registrationEndpoint === "string" && registrationEndpoint.length > 0
      ? { registrationEndpoint: parseOAuthUrl(registrationEndpoint, "registration_endpoint").toString() }
      : {}),
    codeChallengeMethodsSupported: readStringList(json, "code_challenge_methods_supported"),
    scopesSupported: readStringList(json, "scopes_supported"),
    ...(json.client_id_metadata_document_supported === true ? { clientIdMetadataDocumentSupported: true } : {}),
    tokenEndpointAuthMethodsSupported: readStringList(json, "token_endpoint_auth_methods_supported"),
  }
}

// RFC 8414 section 3.1 and OpenID Connect Discovery 1.0, in the order the MCP
// authorization spec requires: path insertion first, OIDC path appending last.
function metadataUrls(issuer: URL): string[] {
  const path = issuer.pathname.replace(/\/+$/, "")
  const origin = issuer.origin
  if (path === "") {
    return [`${origin}/.well-known/oauth-authorization-server`, `${origin}/.well-known/openid-configuration`]
  }
  return [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    `${origin}${path}/.well-known/openid-configuration`,
  ]
}

export async function fetchAuthorizationServerMetadata(
  issuer: string,
  fetchImpl: OAuthFetch,
): Promise<AuthorizationServerMetadata> {
  const issuerUrl = parseOAuthUrl(issuer, "Authorization server URL")
  for (const url of metadataUrls(issuerUrl)) {
    const metadata = await fetchMetadata(url, fetchImpl)
    if (metadata.ok) return parseMetadataFields(metadata.json, issuer)
    if (metadata.status < 400 || metadata.status >= 500) {
      throw new Error(`OAuth authorization server metadata fetch failed (${metadata.status})`)
    }
  }
  throw new Error("OAuth authorization server metadata not found")
}
