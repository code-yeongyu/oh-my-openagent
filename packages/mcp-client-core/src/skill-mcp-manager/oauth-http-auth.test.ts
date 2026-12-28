import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OAuthFetch, OAuthServerMetadata } from "../mcp-oauth/discovery"
import { resetDiscoveryCache } from "../mcp-oauth/discovery"
import { McpOAuthProvider } from "../mcp-oauth/provider"
import type { OAuthTokenData } from "../mcp-oauth/storage"
import { SkillMcpManager } from "./manager"

type Rpc = { id?: number | string; method: string }

const info = { serverName: "remote", skillName: "test", sessionID: "oauth" }
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR
let directory: string
let servers: ReturnType<typeof Bun.serve>[]

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "skill-mcp-oauth-http-"))
  process.env.OPENCODE_CONFIG_DIR = directory
  servers = []
  resetDiscoveryCache()
})

afterEach(async () => {
  for (const server of servers) await server.stop(true)
  if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
  else process.env.OPENCODE_CONFIG_DIR = originalConfigDir
  rmSync(directory, { recursive: true, force: true })
  resetDiscoveryCache()
})

// A modern MCP server whose authorization is decided per request; GET routes
// serve documents such as protected resource metadata.
function serveMcp(
  authorize: (rpc: Rpc, authorization: string | null) => Response | undefined,
  documents: Record<string, (origin: string) => unknown> = {},
) {
  const seen: { method: string; authorization: string | null }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      const document = documents[path]
      if (request.method === "GET" && document) return Response.json(document(new URL(request.url).origin))
      if (request.method !== "POST") return new Response(null, { status: 405 })
      const rpc = (await request.json()) as Rpc
      if (rpc.id === undefined) return new Response(null, { status: 202 })
      const authorization = request.headers.get("authorization")
      seen.push({ method: rpc.method, authorization })
      const rejection = authorize(rpc, authorization)
      if (rejection) return rejection
      const result =
        rpc.method === "server/discover"
          ? { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
          : { resultType: "complete", tools: [] }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result })
    },
  })
  servers.push(server)
  return { url: server.url.href, seen }
}

describe("skill MCP HTTP connections authorize from the server's responses", () => {
  it("D-67 refreshes after a 401 mid-session and the retried request carries the new token", async () => {
    // given
    let revoked = false
    const server = serveMcp((rpc, authorization) => {
      if (rpc.method === "tools/list") revoked = true
      return revoked && authorization === "Bearer access-1" ? new Response("Unauthorized", { status: 401 }) : undefined
    })
    let current: OAuthTokenData = { accessToken: "access-1", refreshToken: "refresh-1" }
    let refreshes = 0
    const manager = new SkillMcpManager({
      createOAuthProvider: () => ({
        tokens: () => current,
        login: async () => current,
        refresh: async () => {
          refreshes++
          current = { accessToken: "access-2", refreshToken: "refresh-2" }
          return current
        },
      }),
    })
    try {
      // when
      const tools = await manager.listTools(info, { skillName: "test", config: { url: server.url, oauth: {} } })
      // then
      expect(tools).toEqual([])
      expect(refreshes).toBe(1)
      expect(server.seen.at(-1)).toEqual({ method: "tools/list", authorization: "Bearer access-2" })
    } finally {
      await manager.disconnectAll()
    }
  })

  it("D-63 signs in through the resource_metadata URL named by the 401 challenge", async () => {
    // given
    const authServer = "https://as.example"
    let metadataUrl = ""
    const server = serveMcp(
      (_rpc, authorization) =>
        authorization === "Bearer granted"
          ? undefined
          : new Response("", {
              status: 401,
              headers: { "www-authenticate": `Bearer resource_metadata="${metadataUrl}"` },
            }),
      { "/metadata/custom": (origin) => ({ resource: `${origin}/`, authorization_servers: [authServer] }) },
    )
    metadataUrl = new URL("/metadata/custom", server.url).href
    const authorizationServer: OAuthFetch = async (input, init) => {
      const url = input.toString()
      if (url === `${authServer}/.well-known/oauth-authorization-server`) {
        return Response.json({
          issuer: authServer,
          authorization_endpoint: `${authServer}/authorize`,
          token_endpoint: `${authServer}/token`,
          code_challenge_methods_supported: ["S256"],
        })
      }
      if (url === `${authServer}/token`) return Response.json({ access_token: "granted" })
      return fetch(input, init)
    }
    class ApprovingProvider extends McpOAuthProvider {
      override async redirectToAuthorization(_metadata: OAuthServerMetadata): Promise<{ code: string }> {
        this.saveCodeVerifier("synthetic-verifier")
        return { code: "synthetic-code" }
      }
    }
    const manager = new SkillMcpManager({
      createOAuthProvider: (options) => new ApprovingProvider({ ...options, fetch: authorizationServer }),
    })
    try {
      // when
      const tools = await manager.listTools(info, {
        skillName: "test",
        config: { url: server.url, oauth: { clientId: "configured" } },
      })
      // then
      expect(tools).toEqual([])
      expect(server.seen.at(-1)?.authorization).toBe("Bearer granted")
    } finally {
      await manager.disconnectAll()
    }
  })
})
