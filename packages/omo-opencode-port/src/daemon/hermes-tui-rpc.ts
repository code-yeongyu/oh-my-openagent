// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Loopback RPC server for the tui_gateway method table (S6-G01/G02,
// W10): serves hermes-tui-gateway methods over Bun.serve with a
// token gate, and exports the pure stdio-parity handler
// (handleHermesTuiRpcHttp / handleHermesTuiRpcEnvelope) that tests
// and the stdio surface drive without a socket. The lead wires this
// into src/daemon/server.ts; this module never edits it. No timers,
// no retries: one request, one envelope answer.

import {
  handleHermesTuiRpc,
  type HermesTuiRpcHandler,
  type HermesTuiRpcResponse,
} from "../features/hermes-tui-gateway.ts"

export interface HermesTuiRpcServerDeps {
  methods: ReadonlyMap<string, HermesTuiRpcHandler>
  /** Loopback RPC token. Absent/empty refuses every call (token floor). */
  token?: string
  port?: number
  hostname?: string
  maxBodyBytes?: number
}

export interface HermesTuiRpcHttpResult {
  status: number
  body: string
}

const DEFAULT_MAX_BODY_BYTES = 1_048_576

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (provided === undefined || provided.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) diff |= (provided.charCodeAt(i) ^ expected.charCodeAt(i)) & 0xff
  return diff === 0
}

function bearerToken(req: Request): string | undefined {
  const auth = req.headers.get("authorization") ?? ""
  if (auth.startsWith("Bearer ")) return auth.slice("Bearer ".length)
  return req.headers.get("x-hermes-rpc-token") ?? undefined
}

/** Stdio-parity surface: one parsed envelope in, one response envelope out. */
export async function handleHermesTuiRpcEnvelope(
  methods: ReadonlyMap<string, HermesTuiRpcHandler>,
  envelope: unknown,
): Promise<HermesTuiRpcResponse> {
  return handleHermesTuiRpc(methods, envelope)
}

/**
 * Pure HTTP handler (no socket): POST /rpc with a JSON envelope.
 * Token gate runs before body parsing concerns: no configured token
 * refuses everything; a mismatched token refuses 401. Unknown
 * methods answer through the gateway's method_not_found envelope
 * with HTTP 200 (JSON-RPC semantics: the error lives in the body).
 */
export async function handleHermesTuiRpcHttp(
  deps: HermesTuiRpcServerDeps,
  req: Request,
): Promise<HermesTuiRpcHttpResult> {
  const expected = deps.token ?? ""
  if (expected === "") {
    return { status: 401, body: JSON.stringify({ error: "rpc_auth_not_configured", detail: "hermes tui rpc token not configured; every call refused (token floor)" }) }
  }
  if (!tokenMatches(bearerToken(req), expected)) {
    return { status: 401, body: JSON.stringify({ error: "unauthorized", detail: "hermes tui rpc token mismatch; refused" }) }
  }
  const url = new URL(req.url)
  if (url.pathname !== "/rpc") {
    return { status: 404, body: JSON.stringify({ error: "route_not_found", detail: `hermes tui rpc route '${url.pathname}' not found (POST /rpc only)` }) }
  }
  if (req.method.toUpperCase() !== "POST") {
    return { status: 405, body: JSON.stringify({ error: "method_not_allowed", detail: "hermes tui rpc is POST-only" }) }
  }
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const declared = Number(req.headers.get("content-length") ?? "")
  if (Number.isFinite(declared) && declared > maxBody) {
    return { status: 413, body: JSON.stringify({ error: "body_too_large", detail: `hermes tui rpc body exceeds ${maxBody} bytes; refused before read` }) }
  }
  let envelope: unknown
  try {
    envelope = (await req.json()) as unknown
  } catch {
    return { status: 400, body: JSON.stringify({ id: null, error: { code: "invalid_request", message: "hermes tui rpc: body is not valid JSON" } }) }
  }
  const response = await handleHermesTuiRpc(deps.methods, envelope)
  return { status: 200, body: JSON.stringify(response) }
}

export interface HermesTuiRpcServerHandle {
  port: number
  hostname: string
  url: string
  close(): Promise<void>
}

/** Starts the loopback Bun.serve RPC server. Lead wiring owns the call site. */
export function startHermesTuiRpcServer(deps: HermesTuiRpcServerDeps): HermesTuiRpcServerHandle {
  const hostname = deps.hostname ?? "127.0.0.1"
  const server = Bun.serve({
    hostname,
    port: deps.port ?? 0,
    async fetch(req: Request): Promise<Response> {
      const result = await handleHermesTuiRpcHttp(deps, req)
      return new Response(result.body, { status: result.status, headers: { "content-type": "application/json" } })
    },
  })
  const port = server.port ?? deps.port ?? 0
  return {
    port,
    hostname,
    url: `http://${hostname}:${port}`,
    async close(): Promise<void> {
      server.stop(true)
    },
  }
}
