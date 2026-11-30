import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import type { OAuthFetch } from "./discovery"
import { isolateOAuthStorage } from "./oauth-flow-fixture"
import { McpOAuthProvider } from "./provider"
import { saveToken } from "./storage"

const resource = "https://h.example/mcp"
const issuer = "https://as.example"

isolateOAuthStorage()

// A grant whose refresh tokens rotate: each one is accepted exactly once.
function rotatingGrant() {
  const presented: string[] = []
  let live = "refresh-1"
  let generation = 1
  return {
    presented,
    redeem(refreshToken: string): Response {
      presented.push(refreshToken)
      if (refreshToken !== live) return Response.json({ error: "invalid_grant" }, { status: 400 })
      generation++
      live = `refresh-${generation}`
      return Response.json({ access_token: `access-${generation}`, refresh_token: live })
    },
  }
}

function seedExpiredToken(serverUrl: string, tokenIssuer: string): void {
  saveToken(serverUrl, serverUrl, {
    issuer: tokenIssuer,
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: 1,
    clientInfo: { issuer: tokenIssuer, clientId: "client" },
  })
}

async function bounded<T>(promise: Promise<T>, what: string): Promise<T> {
  const timeout = Promise.withResolvers<T>()
  const timer = setTimeout(() => timeout.reject(new Error(`waited 20 s for ${what}`)), 20_000)
  try {
    return await Promise.race([promise, timeout.promise])
  } finally {
    clearTimeout(timer)
  }
}

describe("refresh across processes (D-70)", () => {
  it("two providers without a shared in-process mutex spend a rotating refresh token once", async () => {
    // given
    const grant = rotatingGrant()
    const fetch: OAuthFetch = async (input, init) => {
      const url = input.toString()
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource, authorization_servers: [issuer] })
      }
      if (url.includes("/.well-known/")) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          code_challenge_methods_supported: ["S256"],
        })
      }
      return grant.redeem(new URLSearchParams(String(init?.body)).get("refresh_token") ?? "")
    }
    seedExpiredToken(resource, issuer)
    const first = new McpOAuthProvider({ serverUrl: resource, fetch })
    const second = new McpOAuthProvider({ serverUrl: resource, fetch })
    // when
    const results = await Promise.all([first.refresh("refresh-1"), second.refresh("refresh-1")])
    // then
    expect(grant.presented).toEqual(["refresh-1"])
    expect(results.map((token) => token.accessToken)).toEqual(["access-2", "access-2"])
    expect(second.tokens()?.refreshToken).toBe("refresh-2")
  })

  it("two processes refreshing together spend a rotating refresh token once", async () => {
    // given
    const grant = rotatingGrant()
    let base = ""
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname
        if (path.startsWith("/.well-known/oauth-protected-resource")) {
          return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] })
        }
        if (path === "/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            code_challenge_methods_supported: ["S256"],
          })
        }
        return grant.redeem(new URLSearchParams(await request.text()).get("refresh_token") ?? "")
      },
    })
    base = `http://127.0.0.1:${server.port}`
    seedExpiredToken(`${base}/mcp`, base)
    const provider = new URL("./provider.ts", import.meta.url).href
    const worker = [
      `import { McpOAuthProvider } from ${JSON.stringify(provider)}`,
      `const provider = new McpOAuthProvider({ serverUrl: ${JSON.stringify(`${base}/mcp`)} })`,
      `console.log("ready")`,
      `await Bun.stdin.stream().getReader().read()`,
      `console.log(JSON.stringify(await provider.refresh("refresh-1")))`,
    ].join("\n")
    const children = [0, 1].map(() =>
      Bun.spawn([process.execPath, "-e", worker], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
          TMPDIR: process.env.TMPDIR ?? join(String(process.env.OPENCODE_CONFIG_DIR), "tmp"),
        },
      }),
    )
    try {
      const readers = children.map((child) => child.stdout.getReader())
      const decoder = new TextDecoder()
      const ready = await bounded(
        Promise.all(readers.map(async (reader) => decoder.decode((await reader.read()).value))),
        "both workers to start",
      )
      expect(ready.map((line) => line.trim())).toEqual(["ready", "ready"])
      // when
      for (const child of children) {
        child.stdin.write("go\n")
        await child.stdin.end()
      }
      const exits = await bounded(Promise.all(children.map((child) => child.exited)), "both workers to refresh")
      const outputs = await Promise.all(
        readers.map(async (reader) => {
          let text = ""
          for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
            text += decoder.decode(chunk.value)
          return JSON.parse(text) as { accessToken: string }
        }),
      )
      // then
      expect(exits).toEqual([0, 0])
      expect(grant.presented).toEqual(["refresh-1"])
      expect(outputs.map((token) => token.accessToken)).toEqual(["access-2", "access-2"])
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill()
      await server.stop(true)
    }
  })
})
