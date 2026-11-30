import { describe, expect, it } from "bun:test"
import { approvingBrowser, isolateOAuthStorage, scriptedAuthorizationServer } from "./oauth-flow-fixture"
import { McpOAuthProvider } from "./provider"
import type { ScopeSelectionInput } from "./scope"
import { selectAuthorizationScopes } from "./scope"

isolateOAuthStorage()

describe("selectAuthorizationScopes (D-69)", () => {
  const cases: [string, ScopeSelectionInput, string[]][] = [
    [
      "step-up widens the granted, challenge and configured scopes",
      {
        grantedScopes: ["mcp"],
        stepUpScopes: ["read", "write"],
        challengeScopes: ["admin"],
        configuredScopes: ["read"],
      },
      ["mcp", "read", "write", "admin"],
    ],
    [
      "challenge scope comes first and keeps configured scopes",
      { challengeScopes: ["files:read"], configuredScopes: ["profile"], resourceScopesSupported: ["mcp"] },
      ["files:read", "profile"],
    ],
    [
      "configured scopes beat scopes_supported",
      { configuredScopes: ["profile"], resourceScopesSupported: ["mcp"] },
      ["profile"],
    ],
    [
      "scopes_supported when nothing else names a scope",
      { resourceScopesSupported: ["mcp", "tools"] },
      ["mcp", "tools"],
    ],
    ["no scope at all", {}, []],
    [
      "offline_access when the authorization server offers it",
      { configuredScopes: ["mcp"], authorizationServerScopesSupported: ["mcp", "offline_access"] },
      ["mcp", "offline_access"],
    ],
    ["no offline_access without another scope", { authorizationServerScopesSupported: ["offline_access"] }, []],
  ]
  for (const [label, input, expected] of cases) {
    it(label, () => {
      // when
      const selection = selectAuthorizationScopes(input)
      // then
      expect(selection.scopes).toEqual(expected)
    })
  }
})

describe("scope in the authorization request (D-69)", () => {
  const resource = "https://h.example/mcp"
  const issuer = "https://as.example"

  it("requests the protected resource's scopes_supported when none are configured", async () => {
    // given
    const server = scriptedAuthorizationServer(resource, issuer)
    server.protectedResource.scopes_supported = ["mcp"]
    const browser = approvingBrowser(issuer)
    const provider = new McpOAuthProvider({ serverUrl: resource, fetch: server.fetch, openBrowser: browser.open })
    // when
    await provider.login()
    // then
    expect(browser.opened[0]?.searchParams.get("scope")).toBe("mcp")
  })

  it("requests the challenge scope over scopes_supported", async () => {
    // given
    const server = scriptedAuthorizationServer(resource, issuer)
    server.protectedResource.scopes_supported = ["mcp"]
    const browser = approvingBrowser(issuer)
    const provider = new McpOAuthProvider({ serverUrl: resource, fetch: server.fetch, openBrowser: browser.open })
    // when
    await provider.login({ challenge: { scopes: ["files:read"] } })
    // then
    expect(browser.opened[0]?.searchParams.get("scope")).toBe("files:read")
  })

  it("keeps the granted scope when stepping up", async () => {
    // given
    const server = scriptedAuthorizationServer(resource, issuer)
    server.protectedResource.scopes_supported = ["mcp"]
    const browser = approvingBrowser(issuer)
    const provider = new McpOAuthProvider({ serverUrl: resource, fetch: server.fetch, openBrowser: browser.open })
    await provider.login()
    // when
    await provider.login({
      challenge: { error: "insufficient_scope", scopes: ["files:write"] },
      stepUpScopes: ["files:write"],
    })
    // then
    expect(browser.opened.map((url) => url.searchParams.get("scope"))).toEqual(["mcp", "mcp files:write"])
    expect(provider.tokens()?.scope).toBe("mcp files:write")
  })

  it("asks for consent when offline_access is added", async () => {
    // given
    const server = scriptedAuthorizationServer(resource, issuer)
    server.authorizationServer.scopes_supported = ["mcp", "offline_access"]
    const browser = approvingBrowser(issuer)
    const provider = new McpOAuthProvider({
      serverUrl: resource,
      scopes: ["mcp"],
      fetch: server.fetch,
      openBrowser: browser.open,
    })
    // when
    await provider.login()
    // then
    expect(browser.opened[0]?.searchParams.get("scope")).toBe("mcp offline_access")
    expect(browser.opened[0]?.searchParams.get("prompt")).toBe("consent")
  })
})
