import { describe, expect, it } from "bun:test"
import type { McpOAuthLoginRequest } from "../mcp-oauth/provider"
import type { OAuthTokenData } from "../mcp-oauth/storage"
import { createOAuthFetch } from "./oauth-fetch"

const serverUrl = "https://h.example/mcp"

function fakeProvider(initial: OAuthTokenData | null) {
  let current = initial
  let issued = 1
  const calls = { refresh: 0, logins: [] as McpOAuthLoginRequest[] }
  const next = (): OAuthTokenData => {
    issued++
    current = { accessToken: `access-${issued}`, refreshToken: `refresh-${issued}` }
    return current
  }
  return {
    calls,
    provider: {
      tokens: () => current,
      refresh: async () => {
        calls.refresh++
        return next()
      },
      login: async (request: McpOAuthLoginRequest = {}) => {
        calls.logins.push(request)
        return next()
      },
    },
  }
}

// Answers each request with the next scripted response and records its Authorization header.
function scriptedServer(...responses: Response[]) {
  const authorizations: (string | null)[] = []
  const inner = async (_input: string | URL, init?: RequestInit) => {
    authorizations.push(new Headers(init?.headers).get("authorization"))
    return responses.shift() ?? new Response("{}")
  }
  return { authorizations, inner }
}

const request = { method: "POST", body: "{}" }

describe("OAuth fetch wrapper (D-67)", () => {
  it("refreshes once after a 401 and resends with the new token", async () => {
    // given
    const { calls, provider } = fakeProvider({ accessToken: "access-1", refreshToken: "refresh-1" })
    const server = scriptedServer(new Response("Unauthorized", { status: 401 }))
    const authorized = createOAuthFetch({ serverUrl, configuredScopes: [], provider, inner: server.inner })
    // when
    const response = await authorized(serverUrl, request)
    // then
    expect(response.status).toBe(200)
    expect(calls.refresh).toBe(1)
    expect(server.authorizations).toEqual(["Bearer access-1", "Bearer access-2"])
  })

  it("signs in with the challenge when there is no token to refresh", async () => {
    // given
    const { calls, provider } = fakeProvider(null)
    const server = scriptedServer(
      new Response("", {
        status: 401,
        headers: { "www-authenticate": 'Bearer resource_metadata="https://h.example/meta/prm", scope="files:read"' },
      }),
    )
    const authorized = createOAuthFetch({ serverUrl, configuredScopes: [], provider, inner: server.inner })
    // when
    await authorized(serverUrl, request)
    // then
    expect(calls.logins).toEqual([
      { challenge: { resourceMetadataUrl: "https://h.example/meta/prm", scopes: ["files:read"] } },
    ])
    expect(server.authorizations).toEqual([null, "Bearer access-2"])
  })

  it("steps up on 403 insufficient_scope with the previous and the required scopes", async () => {
    // given
    const { calls, provider } = fakeProvider({ accessToken: "access-1", refreshToken: "refresh-1" })
    const forbidden = () =>
      new Response("", {
        status: 403,
        headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="write"' },
      })
    const server = scriptedServer(forbidden(), new Response("{}"), forbidden())
    const authorized = createOAuthFetch({ serverUrl, configuredScopes: ["read"], provider, inner: server.inner })
    // when
    const first = await authorized(serverUrl, request)
    const repeated = await authorized(serverUrl, request)
    // then
    expect(first.status).toBe(200)
    expect(calls.logins.map((login) => login.stepUpScopes)).toEqual([["read", "write"]])
    expect(repeated.status).toBe(403)
    expect(server.authorizations).toEqual(["Bearer access-1", "Bearer access-2", "Bearer access-2"])
  })

  it("returns a 403 without a scope challenge untouched", async () => {
    // given
    const { calls, provider } = fakeProvider({ accessToken: "access-1", refreshToken: "refresh-1" })
    const server = scriptedServer(new Response("Forbidden", { status: 403 }))
    const authorized = createOAuthFetch({ serverUrl, configuredScopes: [], provider, inner: server.inner })
    // when
    const response = await authorized(serverUrl, request)
    // then
    expect(response.status).toBe(403)
    expect(calls).toEqual({ refresh: 0, logins: [] })
  })

  it("signs in once when the refresh fails and returns a second 401 untouched", async () => {
    // given
    const { calls, provider } = fakeProvider({ accessToken: "access-1", refreshToken: "refresh-1" })
    provider.refresh = async () => {
      calls.refresh++
      throw new Error("invalid_grant")
    }
    const server = scriptedServer(new Response("", { status: 401 }), new Response("", { status: 401 }))
    const authorized = createOAuthFetch({ serverUrl, configuredScopes: [], provider, inner: server.inner })
    // when
    const response = await authorized(serverUrl, request)
    // then
    expect(response.status).toBe(401)
    expect(calls.refresh).toBe(1)
    expect(calls.logins).toHaveLength(1)
    expect(server.authorizations).toEqual(["Bearer access-1", "Bearer access-2"])
  })

  it("refreshes an expired token once before concurrent requests are sent", async () => {
    // given
    const { calls, provider } = fakeProvider({ accessToken: "access-1", refreshToken: "refresh-1", expiresAt: 1 })
    const server = scriptedServer()
    const authorized = createOAuthFetch({ serverUrl, configuredScopes: [], provider, inner: server.inner })
    // when
    await Promise.all([authorized(serverUrl, request), authorized(serverUrl, request)])
    // then
    expect(calls.refresh).toBe(1)
    expect(server.authorizations).toEqual(["Bearer access-2", "Bearer access-2"])
  })

  it("shares one refresh between concurrent 401 responses for the same server", async () => {
    // given
    const { calls, provider } = fakeProvider({ accessToken: "access-1", refreshToken: "refresh-1" })
    const server = scriptedServer(new Response("", { status: 401 }), new Response("", { status: 401 }))
    const authorized = createOAuthFetch({ serverUrl, configuredScopes: [], provider, inner: server.inner })
    // when
    const responses = await Promise.all([authorized(serverUrl, request), authorized(serverUrl, request)])
    // then
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(calls.refresh).toBe(1)
  })
})
