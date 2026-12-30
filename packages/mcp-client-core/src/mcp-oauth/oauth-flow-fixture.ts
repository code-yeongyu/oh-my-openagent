import { afterEach, beforeEach } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OAuthFetch } from "./discovery"
import { resetDiscoveryCache } from "./discovery"

/** Points token storage at a fresh directory for every test of the calling file. */
export function isolateOAuthStorage(): void {
  const originalConfigDir = process.env.OPENCODE_CONFIG_DIR
  let directory = ""
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "omo-oauth-flow-"))
    process.env.OPENCODE_CONFIG_DIR = directory
    resetDiscoveryCache()
  })
  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir
    rmSync(directory, { recursive: true, force: true })
    resetDiscoveryCache()
  })
}

/**
 * A scripted resource and authorization server. Discovery documents are
 * mutable per test; every non-discovery request is logged with its body.
 */
export function scriptedAuthorizationServer(resource: string, issuer: string) {
  const resourceOrigin = new URL(resource).origin
  const server = {
    protectedResource: { resource, authorization_servers: [issuer] } as Record<string, unknown>,
    authorizationServer: {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register`,
      code_challenge_methods_supported: ["S256"],
    } as Record<string, unknown>,
    requests: [] as { url: string; body: URLSearchParams | string }[],
    fetch: (async (input, init) => {
      const url = input.toString()
      if (url.startsWith(`${resourceOrigin}/.well-known/oauth-protected-resource`)) {
        return Response.json(server.protectedResource)
      }
      if (url === `${issuer}/.well-known/oauth-authorization-server`) return Response.json(server.authorizationServer)
      if (url.includes("/.well-known/")) return new Response("", { status: 404 })
      const body = String(init?.body ?? "")
      server.requests.push({ url, body: url.endsWith("/token") ? new URLSearchParams(body) : body })
      if (url === `${issuer}/register`) return Response.json({ client_id: "registered" })
      if (url === `${issuer}/token`) return Response.json({ access_token: "access", refresh_token: "refresh" })
      return new Response("", { status: 404 })
    }) as OAuthFetch,
    tokenRequest(): URLSearchParams {
      const request = server.requests.find((entry) => entry.url === `${issuer}/token`)
      if (!request || typeof request.body === "string") throw new Error("no token request was sent")
      return request.body
    },
  }
  return server
}

/** Plays a user who approves: records each authorization URL and answers through the real loopback callback. */
export function approvingBrowser(issuer: string) {
  const opened: URL[] = []
  return {
    opened,
    open(url: string): void {
      const authorizationUrl = new URL(url)
      opened.push(authorizationUrl)
      const callback = new URL(authorizationUrl.searchParams.get("redirect_uri") ?? "")
      callback.searchParams.set("code", "synthetic-code")
      callback.searchParams.set("state", authorizationUrl.searchParams.get("state") ?? "")
      callback.searchParams.set("iss", issuer)
      void fetch(callback)
    },
  }
}
