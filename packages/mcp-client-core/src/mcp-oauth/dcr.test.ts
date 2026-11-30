import { describe, expect, it } from "bun:test"
import type { ClientCredentials, DcrFetch } from "./dcr"
import { getOrRegisterClient } from "./dcr"
import { approvingBrowser, isolateOAuthStorage, scriptedAuthorizationServer } from "./oauth-flow-fixture"
import { McpOAuthProvider } from "./provider"

isolateOAuthStorage()

function registrationEndpoint() {
  const posts: string[] = []
  const fetch: DcrFetch = async (input) => {
    posts.push(input)
    return { ok: true, json: async () => ({ client_id: "registered" }) }
  }
  return { posts, fetch }
}

function emptyStorage() {
  let stored: ClientCredentials | null = null
  return {
    getClientRegistration: () => stored,
    setClientRegistration: (_server: string, credentials: ClientCredentials) => {
      stored = credentials
    },
  }
}

const common = {
  registrationEndpoint: "https://as.example/register",
  clientName: "omo",
  redirectUris: ["http://127.0.0.1:19877/callback"],
  tokenEndpointAuthMethod: "none" as const,
}

describe("client registration priority (D-66)", () => {
  it("returns a configured client id without any request", async () => {
    // given
    const endpoint = registrationEndpoint()
    // when
    const client = await getOrRegisterClient({
      ...common,
      clientId: "pre",
      storage: emptyStorage(),
      fetch: endpoint.fetch,
    })
    // then
    expect(client).toEqual({ clientId: "pre" })
    expect(endpoint.posts).toEqual([])
  })

  it("uses the client metadata document URL when the server supports it", async () => {
    // given
    const endpoint = registrationEndpoint()
    // when
    const client = await getOrRegisterClient({
      ...common,
      clientMetadataUrl: "https://omo.example/oauth/client.json",
      clientIdMetadataDocumentSupported: true,
      storage: emptyStorage(),
      fetch: endpoint.fetch,
    })
    // then
    expect(client).toEqual({ clientId: "https://omo.example/oauth/client.json" })
    expect(endpoint.posts).toEqual([])
  })

  it("registers dynamically when metadata documents are not supported", async () => {
    // given
    const endpoint = registrationEndpoint()
    // when
    const client = await getOrRegisterClient({
      ...common,
      clientMetadataUrl: "https://omo.example/oauth/client.json",
      clientIdMetadataDocumentSupported: false,
      storage: emptyStorage(),
      fetch: endpoint.fetch,
    })
    // then
    expect(client).toEqual({ clientId: "registered" })
    expect(endpoint.posts).toEqual(["https://as.example/register"])
  })

  it("reports a refused registration as an error instead of continuing without a client", async () => {
    // given
    const refusing: DcrFetch = async () => ({ ok: false, json: async () => ({}) })
    // when
    const registration = getOrRegisterClient({ ...common, storage: emptyStorage(), fetch: refusing })
    // then
    await expect(registration).rejects.toThrow("registration failed")
  })

  it("signs in with a configured client id even where the server offers registration", async () => {
    // given
    const server = scriptedAuthorizationServer("https://h.example/mcp", "https://as.example")
    const browser = approvingBrowser("https://as.example")
    const provider = new McpOAuthProvider({
      serverUrl: "https://h.example/mcp",
      clientId: "configured",
      fetch: server.fetch,
      openBrowser: browser.open,
    })
    // when
    await provider.login()
    // then
    expect(server.requests.map((request) => request.url)).toEqual(["https://as.example/token"])
    expect(browser.opened[0]?.searchParams.get("client_id")).toBe("configured")
    expect(server.tokenRequest().get("client_id")).toBe("configured")
  })
})
