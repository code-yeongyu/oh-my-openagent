import { describe, expect, it } from "bun:test"
import { discoverOAuthServerMetadata } from "./discovery"
import { approvingBrowser, isolateOAuthStorage, scriptedAuthorizationServer } from "./oauth-flow-fixture"
import { McpOAuthProvider } from "./provider"
import { McpOAuthResourceMismatchError } from "./resource-indicator"

const issuer = "https://as.example"

isolateOAuthStorage()

describe("resource indicator (D-72)", () => {
  it("sends the protected resource document's resource on authorization and token requests", async () => {
    // given
    const server = scriptedAuthorizationServer("https://h.example/mcp", issuer)
    server.protectedResource.resource = "https://h.example"
    const browser = approvingBrowser(issuer)
    const provider = new McpOAuthProvider({
      serverUrl: "https://h.example/mcp",
      fetch: server.fetch,
      openBrowser: browser.open,
    })
    // when
    await provider.login()
    // then
    expect(browser.opened[0]?.searchParams.get("resource")).toBe("https://h.example")
    expect(server.tokenRequest().get("resource")).toBe("https://h.example")
  })

  it("refuses a document naming another resource before any authorization URL", async () => {
    // given
    const server = scriptedAuthorizationServer("https://h.example/mcp", issuer)
    server.protectedResource.resource = "https://other.example"
    const browser = approvingBrowser(issuer)
    const provider = new McpOAuthProvider({
      serverUrl: "https://h.example/mcp",
      fetch: server.fetch,
      openBrowser: browser.open,
    })
    // when
    const login = provider.login()
    // then
    await expect(login).rejects.toBeInstanceOf(McpOAuthResourceMismatchError)
    expect(browser.opened).toEqual([])
    expect(server.requests).toEqual([])
  })

  it("discovers an http server on a loopback host", async () => {
    // given
    const server = scriptedAuthorizationServer("http://127.0.0.1:8123/mcp", issuer)
    // when
    const metadata = await discoverOAuthServerMetadata("http://127.0.0.1:8123/mcp", { fetch: server.fetch })
    // then
    expect(metadata.issuer).toBe(issuer)
    expect(metadata.resource).toBe("http://127.0.0.1:8123/mcp")
  })

  it("still refuses an http server on any other host", async () => {
    // given
    const server = scriptedAuthorizationServer("http://h.example/mcp", issuer)
    // when
    const discovery = discoverOAuthServerMetadata("http://h.example/mcp", { fetch: server.fetch })
    // then
    await expect(discovery).rejects.toThrow("https")
  })
})
