// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Web dashboard (S6-W01..W06, W10): a pure route table + request
// handler over injected deps, plus a minimal functional HTML shell
// built in code (no asset files). The auth-token floor comes FIRST:
// with no token configured every route refuses, with a wrong token
// every route refuses 401. Sessions/files backends ride injected
// deps (state-db session lister, confined fs root); other page APIs
// dispatch to deps.apiHandlers or refuse by exact name. The daemon
// mounts this handler in src/daemon/hermes-tui-rpc.ts (lead wiring);
// `dashboardFetchHandler` adapts it to a fetch Request/Response pair.
// No timers, no network beyond the injected deps, no spawn.

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { maskHermesConfigForDisplay } from "./hermes-config-schema.ts"
import { isHermesPathWithinDir, normalizeHermesArchiveEntry } from "./hermes-sandbox-guards.ts"

export interface HermesDashboardRoute {
  path: string
  title: string
  /** REST endpoint backing the page (null: page shell only). */
  api: string | null
  apiMethod: string
}

export const HERMES_DASHBOARD_ROUTES: readonly HermesDashboardRoute[] = [
  { path: "/chat", title: "Chat", api: "/api/chat/message", apiMethod: "POST" },
  { path: "/sessions", title: "Sessions", api: "/api/sessions", apiMethod: "GET" },
  { path: "/files", title: "Files", api: "/api/files", apiMethod: "GET" },
  { path: "/analytics", title: "Analytics", api: "/api/analytics", apiMethod: "GET" },
  { path: "/models", title: "Models", api: "/api/models", apiMethod: "GET" },
  { path: "/logs", title: "Logs", api: "/api/logs", apiMethod: "GET" },
  { path: "/cron", title: "Cron", api: "/api/cron", apiMethod: "GET" },
  { path: "/skills", title: "Skills", api: "/api/skills", apiMethod: "GET" },
  { path: "/plugins", title: "Plugins", api: "/api/plugins", apiMethod: "GET" },
  { path: "/mcp", title: "MCP", api: "/api/mcp", apiMethod: "GET" },
  { path: "/channels", title: "Channels", api: "/api/channels", apiMethod: "GET" },
  { path: "/webhooks", title: "Webhooks", api: "/api/webhooks", apiMethod: "GET" },
  { path: "/pairing", title: "Pairing", api: "/api/pairing", apiMethod: "GET" },
  { path: "/profiles", title: "Profiles", api: "/api/profiles", apiMethod: "GET" },
  { path: "/config", title: "Config", api: "/api/config", apiMethod: "GET" },
  { path: "/env", title: "Env", api: "/api/env", apiMethod: "GET" },
  { path: "/system", title: "System", api: "/api/system", apiMethod: "GET" },
  { path: "/docs", title: "Docs", api: "/api/docs", apiMethod: "GET" },
]

export interface HermesDashboardRequest {
  method: string
  /** Path, optionally with query string. */
  path: string
  token?: string
  body?: unknown
}

export interface HermesDashboardResponse {
  status: number
  contentType: string
  body: string
}

export type HermesDashboardApiHandler = (
  req: HermesDashboardRequest,
) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown }

export interface HermesWebDashboardDeps {
  /** Dashboard auth token. Absent/empty refuses every route (auth floor). */
  authToken?: string
  dataDir?: string
  /** State-db session lister (names/ids only; never message bodies). */
  listSessions?: () => Promise<readonly unknown[]> | readonly unknown[]
  /** Confined filesystem root for the files page/API. */
  filesRoot?: string
  /** Raw hermes config block for the masked config API. */
  config?: unknown
  /** Env NAMES only (values never served) for the env page. */
  envNames?: readonly string[]
  /** Per-API-path handlers for remaining page backends. */
  apiHandlers?: Readonly<Record<string, HermesDashboardApiHandler>>
}

function json(status: number, body: unknown): HermesDashboardResponse {
  return { status, contentType: "application/json", body: JSON.stringify(body) }
}

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (provided === undefined || provided.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) diff |= (provided.charCodeAt(i) ^ expected.charCodeAt(i)) & 0xff
  return diff === 0
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

/** Minimal functional dashboard shell: nav over the 18 routes, each page loads its API JSON into a <pre>. */
export function buildHermesDashboardHtml(routes: readonly HermesDashboardRoute[] = HERMES_DASHBOARD_ROUTES): string {
  const nav = routes.map((r) => `<li><a href="${escapeHtml(r.path)}" data-path="${escapeHtml(r.path)}">${escapeHtml(r.title)}</a></li>`).join("")
  const apiMap = routes
    .filter((r) => r.api !== null)
    .map((r) => `${JSON.stringify(r.path)}:${JSON.stringify(r.api)}`)
    .join(",")
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>Hermes Dashboard</title>',
    "<style>body{font-family:ui-monospace,monospace;margin:2rem}nav a{margin-right:1rem}pre{white-space:pre-wrap}</style></head>",
    "<body><h1>Hermes Dashboard</h1>",
    `<nav><ul>${nav}</ul></nav>`,
    '<main><h2 id="page-title">Dashboard</h2><pre id="out">select a page</pre></main>',
    "<script>",
    `const APIS={${apiMap}};`,
    'async function load(path){const api=APIS[path];document.getElementById("page-title").textContent=path;',
    'if(!api){document.getElementById("out").textContent="page shell only";return;}',
    'const r=await fetch(api,{headers:{"Accept":"application/json"}});',
    'document.getElementById("out").textContent=await r.text();}',
    'document.querySelectorAll("a[data-path]").forEach(a=>a.addEventListener("click",e=>{e.preventDefault();history.pushState(null,"",a.dataset.path);load(a.dataset.path);}));',
    "load(location.pathname);",
    "</script></body></html>",
  ].join("\n")
}

const FILES_READ_CAP_BYTES = 256 * 1024

function filesApi(deps: HermesWebDashboardDeps, url: URL): HermesDashboardResponse {
  if (deps.filesRoot === undefined) {
    return json(503, { error: "files_not_configured", detail: "dashboard files backend dep 'filesRoot' not configured; refused by name" })
  }
  const rel = url.searchParams.get("path") ?? ""
  const normalized = rel === "" ? { ok: true as const, parts: [] as string[], path: "" } : normalizeHermesArchiveEntry(rel)
  if (!normalized.ok) {
    return json(403, { error: "files_path_refused", detail: normalized.error })
  }
  const root = deps.filesRoot
  const target = normalized.parts.length === 0 ? root : join(root, ...normalized.parts)
  if (!isHermesPathWithinDir(root, target)) {
    return json(403, { error: "files_path_refused", detail: `files path '${rel}' escapes the confined root; refused` })
  }
  let st
  try {
    st = statSync(target)
  } catch {
    return json(404, { error: "files_not_found", detail: `files path '${rel}' not found under the confined root` })
  }
  if (st.isDirectory()) {
    const entries = readdirSync(target)
      .sort()
      .map((name) => {
        try {
          const entryStat = statSync(join(target, name))
          return { name, type: entryStat.isDirectory() ? "directory" : "file", size: entryStat.size }
        } catch {
          return { name, type: "unknown", size: 0 }
        }
      })
    return json(200, { path: rel, entries })
  }
  if (st.size > FILES_READ_CAP_BYTES) {
    return json(413, { error: "files_too_large", detail: `file '${rel}' exceeds the ${FILES_READ_CAP_BYTES}-byte read cap` })
  }
  return json(200, { path: rel, size: st.size, content: readFileSync(target, "utf8") })
}

async function apiResponse(deps: HermesWebDashboardDeps, req: HermesDashboardRequest, url: URL): Promise<HermesDashboardResponse> {
  const path = url.pathname
  if (path === "/api/files") return filesApi(deps, url)
  if (path === "/api/sessions") {
    if (deps.listSessions === undefined) {
      return json(503, { error: "sessions_not_configured", detail: "dashboard sessions backend dep 'listSessions' not configured; refused by name" })
    }
    const sessions = await deps.listSessions()
    return json(200, { sessions })
  }
  if (path === "/api/config") {
    if (deps.config === undefined) {
      return json(503, { error: "config_not_configured", detail: "dashboard config dep 'config' not configured; refused by name" })
    }
    return json(200, { config: maskHermesConfigForDisplay(deps.config) })
  }
  if (path === "/api/env") {
    return json(200, { names: [...(deps.envNames ?? [])], note: "names only; values are never served" })
  }
  const handler = deps.apiHandlers?.[path]
  if (handler !== undefined) {
    const result = await handler({ ...req, path })
    return json(result.status, result.body)
  }
  return json(503, { error: "dashboard_api_not_configured", detail: `dashboard api '${path}' has no configured handler dep (apiHandlers['${path}']); refused by name` })
}

/**
 * Pure dashboard request handler. Auth runs before routing: no
 * configured token refuses everything; a mismatched token refuses
 * 401. Page paths serve the HTML shell; API paths dispatch to
 * backends; anything else is route_not_found.
 */
export async function handleHermesDashboardRequest(deps: HermesWebDashboardDeps, req: HermesDashboardRequest): Promise<HermesDashboardResponse> {
  const expected = deps.authToken ?? ""
  if (expected === "") {
    return json(401, {
      error: "dashboard_auth_not_configured",
      detail: "dashboard auth token not configured; every route refused (floor: no token, no dashboard)",
    })
  }
  if (!tokenMatches(req.token, expected)) {
    return json(401, { error: "unauthorized", detail: "dashboard token mismatch; refused" })
  }
  let url: URL
  try {
    url = new URL(req.path, "http://localhost")
  } catch {
    return json(400, { error: "bad_path", detail: `dashboard path '${req.path}' is not parseable` })
  }
  const path = url.pathname
  if (path.startsWith("/api/")) {
    return apiResponse(deps, req, url)
  }
  const route = HERMES_DASHBOARD_ROUTES.find((r) => r.path === path)
  if (route !== undefined) {
    if (req.method.toUpperCase() !== "GET" && req.method.toUpperCase() !== "HEAD") {
      return json(405, { error: "method_not_allowed", detail: `page route '${path}' is GET-only` })
    }
    return { status: 200, contentType: "text/html; charset=utf-8", body: buildHermesDashboardHtml() }
  }
  return json(404, { error: "route_not_found", detail: `dashboard route '${path}' is not in the 18-route table` })
}

/** fetch adapter for the daemon mount (token from Authorization: Bearer or ?token=). */
export function createHermesDashboardFetchHandler(deps: HermesWebDashboardDeps): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    const url = new URL(req.url)
    const auth = req.headers.get("authorization") ?? ""
    const bearer = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined
    const queryToken = url.searchParams.get("token") ?? undefined
    let body: unknown
    if (req.method.toUpperCase() === "POST") {
      try {
        body = (await req.json()) as unknown
      } catch {
        body = undefined
      }
    }
    const result = await handleHermesDashboardRequest(deps, {
      method: req.method,
      path: `${url.pathname}${url.search}`,
      token: bearer ?? queryToken,
      body,
    })
    return new Response(result.body, { status: result.status, headers: { "content-type": result.contentType } })
  }
}

export interface HermesWebDashboardService {
  routes: readonly HermesDashboardRoute[]
  handle: typeof handleHermesDashboardRequest
  html: () => string
  fetchHandler: (req: Request) => Promise<Response>
}

export function createHermesWebDashboardService(deps: HermesWebDashboardDeps): HermesWebDashboardService {
  return {
    routes: HERMES_DASHBOARD_ROUTES,
    handle: (d, req) => handleHermesDashboardRequest({ ...deps, ...d, authToken: d.authToken ?? deps.authToken }, req),
    html: () => buildHermesDashboardHtml(),
    fetchHandler: createHermesDashboardFetchHandler(deps),
  }
}

export function createHermesWebDashboardFeature(deps: HermesWebDashboardDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-web-dashboard",
    apiVersion: 1,
    provides: ["hermes-web-dashboard"],
    configSchema: {
      parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}),
    },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-web-dashboard", createHermesWebDashboardService({ dataDir: ctx.paths.dataDir, ...deps }))
      ctx.log("hermes-web-dashboard ready", { routes: HERMES_DASHBOARD_ROUTES.length, authConfigured: (deps.authToken ?? "") !== "" })
      return {}
    },
  })
}
