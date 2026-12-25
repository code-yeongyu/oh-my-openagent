// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: hermes-agent gateway/platforms/api_server.py
// (aiohttp colocated HTTP surface: 46 routes + /p/<profile>/ prefix
// mirror; Bearer key via scoped secret with a startup guard on
// non-loopback binds) and gateway/platforms/webhook.py (signed webhook
// ingress on its own listener). In the port, features stay pure and
// this daemon module is the ONLY place that binds sockets for the
// Hermes gateway surface: Bun.serve on loopback, api_server routes
// dispatched through hermes-api-server.ts handlers, webhook ingress
// through hermes-webhooks.ts. No timers live here (no keepalive is
// needed; platform transports own their sockets when injected).
// W8 rows H537-H557 daemon edges. The lead wires this into
// src/daemon/server.ts; this module never edits that file.
//
// Auth floor: the Bearer token comes from an env REF name
// (default env:HERMES_API_SERVER_KEY), never argv, never a literal in
// options. Without a configured token every guarded route refuses
// 401 gateway_auth_token_missing and non-loopback binds refuse to
// start. Token values never appear in logs, results, or URLs.

import { timingSafeEqual } from "node:crypto"
import {
  handleHermesApiRequest,
  type HermesApiServerDeps,
} from "../features/hermes-api-server.ts"
import {
  handleHermesWebhook,
  type HermesWebhookDeps,
} from "../features/hermes-webhooks.ts"

export const HERMES_GATEWAY_DEFAULT_TOKEN_REF = "env:HERMES_API_SERVER_KEY" as const
const MAX_BODY_BYTES = 1_048_576

export interface StartHermesGatewayDaemonOptions {
  port?: number
  host?: string
  /** Exact env ref name for the Bearer token, e.g. "env:HERMES_API_SERVER_KEY". A literal value is refused. */
  apiKeyRefName?: string
  env?: NodeJS.ProcessEnv
  apiServerDeps?: HermesApiServerDeps
  webhookDeps?: HermesWebhookDeps
  profileName?: string
}

export interface HermesGatewayDaemonHandle {
  baseUrl: string
  port: number
  close(): Promise<void>
  /** True when a Bearer token is configured (guarded routes still refuse per-request without it). */
  tokenConfigured: boolean
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return normalized === "localhost" || normalized === "::1" || normalized === "[::1]" || normalized.startsWith("127.")
}

function displayHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

/** Resolve the token VALUE from an env: ref name only. Literal values refuse without echoing input. */
export function resolveGatewayTokenValue(refName: string, env: NodeJS.ProcessEnv): { ok: true; value: string } | { ok: false; error: string } {
  if (!refName.startsWith("env:")) {
    return { ok: false, error: "gateway_token_ref_invalid: the api-server token must be named by an env: ref (never a literal value, never argv)" }
  }
  const name = refName.slice("env:".length)
  if (name === "" || /[^A-Za-z0-9_]/.test(name)) {
    return { ok: false, error: "gateway_token_ref_invalid: env ref name is empty or malformed" }
  }
  const value = env[name]
  if (value === undefined || value.trim() === "") {
    return { ok: false, error: `gateway_token_missing: env ref '${refName}' is not configured` }
  }
  return { ok: true, value }
}

function bearerMatches(authorization: string | undefined, expected: string): boolean {
  if (authorization === undefined) return false
  const presented = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : authorization
  const a = Buffer.from(presented, "utf8")
  const b = Buffer.from(expected, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

async function readJsonBody(req: Request): Promise<{ body?: Record<string, unknown>; error?: string }> {
  const text = await req.text()
  if (text.length > MAX_BODY_BYTES) return { error: "request body too large" }
  if (text.trim() === "") return { body: {} }
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "request body must be a JSON object" }
    return { body: parsed as Record<string, unknown> }
  } catch {
    return { error: "request body is not valid JSON" }
  }
}

export function startHermesGatewayDaemon(options: StartHermesGatewayDaemonOptions = {}): HermesGatewayDaemonHandle {
  const host = options.host ?? "127.0.0.1"
  if (!isLoopbackHost(host)) {
    throw new Error(`refusing to bind non-loopback host '${host}' for the Hermes gateway daemon; loopback only`)
  }
  const port = options.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("port must be an integer in 0..65535")
  }
  const env = options.env ?? process.env
  const refName = options.apiKeyRefName ?? HERMES_GATEWAY_DEFAULT_TOKEN_REF
  const resolved = resolveGatewayTokenValue(refName, env)
  const token = resolved.ok ? resolved.value : null
  const profileName = options.profileName ?? "default"
  const apiDeps: HermesApiServerDeps = { ...(options.apiServerDeps ?? {}), profileName }

  const server = Bun.serve({
    hostname: host,
    port,
    async fetch(req: Request): Promise<Response> {
      try {
        const url = new URL(req.url)
        let path = url.pathname.length > 1 && url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname
        const method = req.method.toUpperCase()
        // Profile prefix mirror: /p/<profile><path> routes to the same table (A01).
        if (path.startsWith("/p/")) {
          const rest = path.slice(3)
          const slash = rest.indexOf("/")
          const prefixProfile = slash === -1 ? rest : rest.slice(0, slash)
          if (prefixProfile !== profileName) return jsonResponse({ error: { code: "profile_mismatch", message: "profile_mismatch: no such served profile" }, code: "profile_mismatch" }, 404)
          path = slash === -1 ? "/" : rest.slice(slash)
        }

        // Webhook ingress: POST /webhooks/<route-name-or-path>
        if (path.startsWith("/webhooks/")) {
          if (method !== "POST") return jsonResponse({ error: "method not allowed" }, 405)
          if (options.webhookDeps === undefined) {
            return jsonResponse({ ok: false, code: "webhook_dep_missing", error: "webhook_dep_missing: webhook ingress requires injected webhookDeps", missingDep: "webhookDeps" }, 503)
          }
          const routeKey = decodeURIComponent(path.slice("/webhooks/".length))
          const rawBody = await req.text()
          if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
            return jsonResponse({ ok: false, code: "webhook_body_too_large", error: "webhook_body_too_large: body exceeds the cap" }, 413)
          }
          const headers: Record<string, string> = {}
          req.headers.forEach((value, key) => {
            headers[key.toLowerCase()] = value
          })
          if (headers["x-hermes-webhook-route"] === undefined) headers["x-hermes-webhook-route"] = routeKey
          if (headers["x-hermes-webhook-path"] === undefined) headers["x-hermes-webhook-path"] = routeKey
          const result = await handleHermesWebhook(rawBody, headers, options.webhookDeps)
          return jsonResponse(result.body, result.status)
        }

        // Api-server surface: token gate first (daemon-owned), then pure handlers.
        const isPublicHealth = method === "GET" && (path === "/health" || path === "/v1/health")
        if (!isPublicHealth) {
          if (token === null) {
            return jsonResponse({ error: { code: "gateway_auth_token_missing", message: "gateway_auth_token_missing: no Bearer token is configured for the gateway daemon" }, code: "gateway_auth_token_missing" }, 401)
          }
          if (!bearerMatches(req.headers.get("authorization") ?? undefined, token)) {
            return jsonResponse({ error: { code: "unauthorized", message: "unauthorized: a valid Bearer key is required" }, code: "unauthorized" }, 401)
          }
        }
        const parsed = method === "GET" ? { body: {} } : await readJsonBody(req)
        if (parsed.error !== undefined) return jsonResponse({ error: parsed.error }, 400)
        const headers: Record<string, string> = {}
        req.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value
        })
        const query: Record<string, string> = {}
        url.searchParams.forEach((value, key) => {
          query[key] = value
        })
        const result = await handleHermesApiRequest(
          { method, path, query, body: parsed.body ?? {}, headers },
          { ...apiDeps, validateBearer: undefined },
        )
        return jsonResponse(result.body, result.status)
      } catch (error) {
        const message = error instanceof Error ? error.message : "internal error"
        return jsonResponse({ error: message.replace(/\s+/g, " ").trim().slice(0, 200) || "internal error" }, 500)
      }
    },
  })
  const actualPort = server.port ?? port
  let closed = false
  return {
    baseUrl: `http://${displayHost(host)}:${actualPort}`,
    port: actualPort,
    tokenConfigured: token !== null,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      await server.stop(true)
    },
  }
}
