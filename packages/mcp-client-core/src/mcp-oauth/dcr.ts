import { isRecord } from "@oh-my-opencode/utils"
export type ClientRegistrationRequest = {
  application_type: "native" | "web"
  redirect_uris: string[]
  client_name: string
  grant_types: ["authorization_code", "refresh_token"]
  response_types: ["code"]
  token_endpoint_auth_method: "none" | "client_secret_post"
}

export type ClientCredentials = {
  issuer?: string
  clientId: string
  clientSecret?: string
}

export type ClientRegistrationStorage = {
  getClientRegistration: (serverIdentifier: string) => ClientCredentials | null
  setClientRegistration: (serverIdentifier: string, credentials: ClientCredentials) => void
}

export type DynamicClientRegistrationOptions = {
  registrationEndpoint?: string | null
  serverIdentifier?: string
  clientName: string
  redirectUris: string[]
  tokenEndpointAuthMethod: "none" | "client_secret_post"
  clientId?: string | null
  /** HTTPS URL of this client's Client ID Metadata Document, used as its client id where supported. */
  clientMetadataUrl?: string
  clientIdMetadataDocumentSupported?: boolean
  storage: ClientRegistrationStorage
  fetch?: DcrFetch
}

export type DcrFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>

/**
 * Client registration priority of the MCP authorization spec: a pre-registered
 * (configured) client, then a Client ID Metadata Document, then a stored dynamic
 * registration, then a new dynamic registration. `null` means none is available.
 */
export async function getOrRegisterClient(
  options: DynamicClientRegistrationOptions,
): Promise<ClientCredentials | null> {
  if (options.clientId) return { clientId: options.clientId }
  if (options.clientMetadataUrl && options.clientIdMetadataDocumentSupported) {
    return { clientId: options.clientMetadataUrl }
  }

  const serverIdentifier = options.serverIdentifier ?? options.registrationEndpoint ?? "default"
  const existing = options.storage.getClientRegistration(serverIdentifier)
  if (existing) return existing

  if (!options.registrationEndpoint) return null

  const fetchImpl = options.fetch ?? globalThis.fetch
  const request: ClientRegistrationRequest = {
    application_type: options.redirectUris.some((uri) => {
      const url = new URL(uri)
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      )
    })
      ? "web"
      : "native",
    redirect_uris: options.redirectUris,
    client_name: options.clientName,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: options.tokenEndpointAuthMethod,
  }

  const response = await fetchImpl(options.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  })
  if (!response.ok) {
    throw new Error("OAuth dynamic client registration failed: the registration endpoint refused the request")
  }
  const parsed = parseRegistrationResponse(await response.json())
  if (!parsed) {
    throw new Error("OAuth dynamic client registration failed: the response carries no client_id")
  }

  options.storage.setClientRegistration(serverIdentifier, parsed)
  return parsed
}

function parseRegistrationResponse(data: unknown): ClientCredentials | null {
  if (!isRecord(data)) return null
  const clientId = data.client_id
  if (typeof clientId !== "string" || clientId.length === 0) return null

  const clientSecret = data.client_secret
  if (typeof clientSecret === "string" && clientSecret.length > 0) {
    return { clientId, clientSecret }
  }

  return { clientId }
}
