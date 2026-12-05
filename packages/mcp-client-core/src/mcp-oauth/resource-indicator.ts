import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js"

export function getResourceIndicator(url: string): string {
  const parsed = new URL(url)
  parsed.search = ""
  parsed.hash = ""

  let normalized = parsed.toString()
  if (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1)
  }

  return normalized
}

export function addResourceToParams(params: URLSearchParams, resource: string): void {
  params.set("resource", resource)
}

export class McpOAuthResourceMismatchError extends Error {
  constructor(
    readonly serverUrl: string,
    readonly documentedResource: string,
  ) {
    super(`OAuth protected resource metadata names ${documentedResource}, which does not cover ${serverUrl}`)
    this.name = "McpOAuthResourceMismatchError"
  }
}

/**
 * RFC 8707 resource indicator for a server: the protected resource document's
 * `resource`, verbatim, when it covers the server URL (same origin, path prefix);
 * the normalized server URL when no document names one.
 */
export function selectResourceIndicator(serverUrl: string, documentedResource: string | undefined): string {
  if (documentedResource === undefined) return getResourceIndicator(serverUrl)
  if (!checkResourceAllowed({ requestedResource: serverUrl, configuredResource: documentedResource })) {
    throw new McpOAuthResourceMismatchError(serverUrl, documentedResource)
  }
  return documentedResource
}
