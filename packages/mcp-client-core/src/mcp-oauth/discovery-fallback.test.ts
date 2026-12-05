import { afterEach, describe, expect, it } from "bun:test"
import { discoverOAuthServerMetadata, resetDiscoveryCache } from "./discovery"

afterEach(() => {
  resetDiscoveryCache()
})

function asDocument(issuer: string): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    code_challenge_methods_supported: ["S256"],
  }
}

// Answers only the listed URLs (a number is a bare status); everything else is
// a 404, so a client that guesses another location fails instead of passing.
function scripted(documents: Record<string, Record<string, unknown> | number>) {
  const calls: string[] = []
  const fetch = async (input: string | URL) => {
    const url = input.toString()
    calls.push(url)
    const answer = documents[url]
    if (typeof answer === "number") return new Response("", { status: answer })
    return answer ? Response.json(answer) : new Response("", { status: 404 })
  }
  return { calls, fetch }
}

describe("OAuth discovery without protected-resource metadata", () => {
  it("discovers a path-served resource using the origin as authorization server", async () => {
    // given
    const resource = "https://mcp.example.com:8443/mcp"
    const origin = "https://mcp.example.com:8443"
    const { calls, fetch } = scripted({ [`${origin}/.well-known/oauth-authorization-server`]: asDocument(origin) })
    // when
    const metadata = await discoverOAuthServerMetadata(resource, { fetch })
    // then
    expect(metadata.issuer).toBe(origin)
    expect(metadata.resource).toBe(resource)
    expect(calls).toEqual([
      `${origin}/.well-known/oauth-protected-resource/mcp`,
      `${origin}/.well-known/oauth-protected-resource`,
      `${origin}/.well-known/oauth-authorization-server`,
    ])
  })

  it("never consults the origin document for a PRM-named path issuer", async () => {
    // given
    const origin = "https://mcp.example.com"
    const { calls, fetch } = scripted({
      [`${origin}/.well-known/oauth-protected-resource`]: { authorization_servers: [`${origin}/tenant`] },
      [`${origin}/.well-known/oauth-authorization-server`]: asDocument(origin),
    })
    // when
    const discovery = discoverOAuthServerMetadata(`${origin}/mcp`, { fetch })
    // then
    await expect(discovery).rejects.toThrow("not found")
    expect(calls).not.toContain(`${origin}/.well-known/oauth-authorization-server`)
  })

  it("normalizes a configured root URL with a trailing slash into the resource indicator", async () => {
    // given
    const origin = "https://mcp.example.com"
    const { fetch } = scripted({ [`${origin}/.well-known/oauth-authorization-server`]: asDocument(origin) })
    // when
    const metadata = await discoverOAuthServerMetadata(`${origin}/`, { fetch })
    // then
    expect(metadata.issuer).toBe(origin)
    expect(metadata.resource).toBe(origin)
  })
})

describe("protected resource metadata candidates (RFC 9728)", () => {
  it("D-63 finds metadata published only at the path-inserted well-known URL", async () => {
    // given
    const prm = "https://h.example/.well-known/oauth-protected-resource/tenant/mcp"
    const { calls, fetch } = scripted({
      [prm]: { resource: "https://h.example/tenant/mcp", authorization_servers: ["https://as.example"] },
      "https://as.example/.well-known/oauth-authorization-server": asDocument("https://as.example"),
    })
    // when
    const metadata = await discoverOAuthServerMetadata("https://h.example/tenant/mcp", { fetch })
    // then
    expect(metadata.issuer).toBe("https://as.example")
    expect(calls[0]).toBe(prm)
    expect(calls).not.toContain("https://h.example/.well-known/oauth-protected-resource")
  })

  it("D-63 asks the challenge's resource_metadata URL first", async () => {
    // given
    const { calls, fetch } = scripted({
      "https://h.example/meta/prm": {
        resource: "https://h.example/mcp",
        authorization_servers: ["https://as.example"],
      },
      "https://as.example/.well-known/oauth-authorization-server": asDocument("https://as.example"),
    })
    // when
    const metadata = await discoverOAuthServerMetadata("https://h.example/mcp", {
      fetch,
      resourceMetadataUrl: "https://h.example/meta/prm",
    })
    // then
    expect(metadata.issuer).toBe("https://as.example")
    expect(calls[0]).toBe("https://h.example/meta/prm")
  })

  it("D-63 fails instead of falling back when a candidate answers 503", async () => {
    // given
    const { calls, fetch } = scripted({ "https://h.example/.well-known/oauth-protected-resource/mcp": 503 })
    // when
    const discovery = discoverOAuthServerMetadata("https://h.example/mcp", { fetch })
    // then
    await expect(discovery).rejects.toThrow("503")
    expect(calls).toEqual(["https://h.example/.well-known/oauth-protected-resource/mcp"])
  })
})

describe("authorization server metadata candidates (RFC 8414 and OIDC)", () => {
  it("D-64 falls back to openid-configuration for an issuer without a path", async () => {
    // given
    const { calls, fetch } = scripted({
      "https://h.example/.well-known/oauth-protected-resource": { authorization_servers: ["https://as.example"] },
      "https://as.example/.well-known/openid-configuration": asDocument("https://as.example"),
    })
    // when
    const metadata = await discoverOAuthServerMetadata("https://h.example", { fetch })
    // then
    expect(metadata.tokenEndpoint).toBe("https://as.example/token")
    expect(calls.slice(1)).toEqual([
      "https://as.example/.well-known/oauth-authorization-server",
      "https://as.example/.well-known/openid-configuration",
    ])
  })

  it("D-64 finds OIDC metadata by path appending after the two insertions", async () => {
    // given
    const issuer = "https://as.example/tenant1"
    const { calls, fetch } = scripted({
      "https://h.example/.well-known/oauth-protected-resource": { authorization_servers: [issuer] },
      "https://as.example/tenant1/.well-known/openid-configuration": asDocument(issuer),
    })
    // when
    const metadata = await discoverOAuthServerMetadata("https://h.example", { fetch })
    // then
    expect(metadata.authorizationEndpoint).toBe(`${issuer}/authorize`)
    expect(calls.slice(1)).toEqual([
      "https://as.example/.well-known/oauth-authorization-server/tenant1",
      "https://as.example/.well-known/openid-configuration/tenant1",
      "https://as.example/tenant1/.well-known/openid-configuration",
    ])
  })
})
