import { describe, expect, it } from "bun:test"
import { McpOAuthPkceUnsupportedError } from "./oauth-authorization-flow"
import { approvingBrowser, isolateOAuthStorage, scriptedAuthorizationServer } from "./oauth-flow-fixture"
import { McpOAuthProvider } from "./provider"

const resource = "https://h.example/mcp"
const issuer = "https://as.example"

isolateOAuthStorage()

describe("PKCE S256 support check (D-65)", () => {
  for (const [label, methods] of [
    ["absent", undefined],
    ["without S256", ["plain"]],
  ] as const) {
    it(`refuses to authorize when code_challenge_methods_supported is ${label}`, async () => {
      // given
      const server = scriptedAuthorizationServer(resource, issuer)
      server.authorizationServer.code_challenge_methods_supported = methods
      const browser = approvingBrowser(issuer)
      const provider = new McpOAuthProvider({ serverUrl: resource, fetch: server.fetch, openBrowser: browser.open })
      // when
      const login = provider.login()
      // then
      await expect(login).rejects.toBeInstanceOf(McpOAuthPkceUnsupportedError)
      expect(server.requests).toEqual([])
      expect(browser.opened).toEqual([])
      expect(provider.redirectUrl()).toBe("http://127.0.0.1:19877/callback")
    })
  }

  it("proceeds to the authorization URL when S256 is advertised", async () => {
    // given
    const server = scriptedAuthorizationServer(resource, issuer)
    const browser = approvingBrowser(issuer)
    const provider = new McpOAuthProvider({ serverUrl: resource, fetch: server.fetch, openBrowser: browser.open })
    // when
    await provider.login()
    // then
    expect(browser.opened[0]?.searchParams.get("code_challenge_method")).toBe("S256")
  })
})
