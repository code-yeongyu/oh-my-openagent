// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Loopback OAuth callback handler for the Hermes provider flows
// (S2-A03/A05/A13/A14 in .omo/plans/omo-opencode-port/research/hermes/
// 02-providers-auth.md section 4): S256 PKCE codes land on a literal
// 127.0.0.1 listener, the state nonce is compared constant-time, and
// each grant is single-use. Shape mirrors src/daemon/server.ts route
// conventions and the W1 hermes-secrets-route.ts handler:
// (path, method, ctx, body?) -> { status, body } | undefined, where
// undefined means "not my path, fall through". The lead wires the
// route into server.ts; this module starts no listener and runs no
// timers (expiry is checked against the injected clock per request).
//
// Grant custody: pending grants (state -> verifier) live server-side
// in memory and, when a dataDir is configured, in a 0600 file under
// {dataDir}/hermes/auth-grants.json. The code + verifier are handed to
// the in-process ctx.onGrant callback exactly once; they never appear
// in the HTTP response body. Expired and replayed states refuse
// without echoing any value.

import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { atomicWriteJson, readJsonSafe } from "../kernel/dori-helpers.ts"
import { hermesStateEquals } from "../features/hermes-auth-flows.ts"
import { hermesRootDir } from "../features/hermes-profiles.ts"

export const HERMES_AUTH_CALLBACK_PATH = "/hermes/auth/callback" as const
export const HERMES_AUTH_CODEX_CALLBACK_PATH = "/auth/callback" as const
export const HERMES_AUTH_OPENROUTER_PREFIX = "/hermes/auth/openrouter" as const
export const HERMES_AUTH_GRANTS_FILE = "auth-grants.json" as const
export const HERMES_AUTH_GRANT_TTL_MS = 300_000

const KNOWN_PATHS: ReadonlySet<string> = new Set([HERMES_AUTH_CALLBACK_PATH, HERMES_AUTH_CODEX_CALLBACK_PATH])

export interface HermesAuthGrant {
  state: string
  code: string
  verifier: string
  flowId: string
  profileId: string
  expiresAtMs: number
}

interface PendingGrant {
  state: string
  verifier: string
  flowId: string
  profileId: string
  redirectPath: string
  expiresAtMs: number
  used: boolean
}

export interface HermesAuthGrantStoreDeps {
  dataDir?: string
  nowMs?: () => number
  randomState?: () => string
  ttlMs?: number
}

export interface HermesAuthBeginInput {
  flowId: string
  profileId: string
  verifier: string
  redirectPath?: string
  state?: string
}

export interface HermesAuthGrantStore {
  begin(input: HermesAuthBeginInput): { state: string; expiresAtMs: number; redirectPath: string }
  consume(state: string, code: string): { ok: true; grant: HermesAuthGrant } | { ok: false; code: "unknown_state" | "expired_state" | "replayed_state"; error: string }
  hasPath(path: string): boolean
  pendingCount(): number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function grantsPath(dataDir: string): string {
  return join(hermesRootDir(dataDir), HERMES_AUTH_GRANTS_FILE)
}

/**
 * Single-use grant store. `consume` marks the grant used BEFORE
 * returning the code, so a replay (or a second concurrent callback)
 * can never spend the same authorization code twice. Persistence is
 * pending-only and 0600; a corrupt file loads as an empty store.
 */
export function createHermesAuthGrantStore(deps: HermesAuthGrantStoreDeps = {}): HermesAuthGrantStore {
  const now = deps.nowMs ?? Date.now
  const ttlMs = deps.ttlMs ?? HERMES_AUTH_GRANT_TTL_MS
  const pending = new Map<string, PendingGrant>()
  const spent = new Set<string>()
  const paths = new Set<string>(KNOWN_PATHS)

  if (deps.dataDir !== undefined && deps.dataDir !== "") {
    const raw = readJsonSafe<unknown>(grantsPath(deps.dataDir))
    if (isRecord(raw) && Array.isArray(raw["pending"])) {
      for (const row of raw["pending"]) {
        if (!isRecord(row)) continue
        const state = row["state"]
        const verifier = row["verifier"]
        const flowId = row["flowId"]
        const profileId = row["profileId"]
        const expiresAtMs = row["expiresAtMs"]
        if (typeof state !== "string" || typeof verifier !== "string" || typeof flowId !== "string" || typeof profileId !== "string" || typeof expiresAtMs !== "number") continue
        pending.set(state, {
          state,
          verifier,
          flowId,
          profileId,
          redirectPath: typeof row["redirectPath"] === "string" ? row["redirectPath"] : HERMES_AUTH_CALLBACK_PATH,
          expiresAtMs,
          used: false,
        })
      }
    }
  }

  const persist = (): void => {
    if (deps.dataDir === undefined || deps.dataDir === "") return
    try {
      const rows = [...pending.values()].filter((grant) => !grant.used).map((grant) => ({ ...grant }))
      atomicWriteJson(grantsPath(deps.dataDir), { version: 1, pending: rows }, { mode: 0o600 })
    } catch {
      // In-memory grants stay authoritative for this process.
    }
  }

  return {
    begin(input) {
      const state = input.state ?? (deps.randomState !== undefined ? deps.randomState() : randomBytes(24).toString("base64url"))
      const redirectPath = input.redirectPath ?? HERMES_AUTH_CALLBACK_PATH
      const grant: PendingGrant = {
        state,
        verifier: input.verifier,
        flowId: input.flowId,
        profileId: input.profileId,
        redirectPath,
        expiresAtMs: now() + ttlMs,
        used: false,
      }
      pending.set(state, grant)
      paths.add(redirectPath)
      // OpenRouter shape: the nonce rides in the callback path itself.
      paths.add(`${HERMES_AUTH_OPENROUTER_PREFIX}/${state}`)
      persist()
      return { state, expiresAtMs: grant.expiresAtMs, redirectPath }
    },

    consume(state, code) {
      if ([...spent].some((candidate) => hermesStateEquals(candidate, state))) {
        return { ok: false, code: "replayed_state", error: "auth callback state already used" }
      }
      const match = [...pending.keys()].find((candidate) => hermesStateEquals(candidate, state))
      if (match === undefined) {
        return { ok: false, code: "unknown_state", error: "auth callback state not recognized" }
      }
      const grant = pending.get(match)
      if (grant === undefined) return { ok: false, code: "unknown_state", error: "auth callback state not recognized" }
      if (grant.used) return { ok: false, code: "replayed_state", error: "auth callback state already used" }
      if (now() > grant.expiresAtMs) {
        pending.delete(match)
        spent.add(match)
        persist()
        return { ok: false, code: "expired_state", error: "auth callback state expired" }
      }
      grant.used = true
      pending.delete(match)
      spent.add(match)
      persist()
      return {
        ok: true,
        grant: { state: match, code, verifier: grant.verifier, flowId: grant.flowId, profileId: grant.profileId, expiresAtMs: grant.expiresAtMs },
      }
    },

    hasPath(path) {
      return paths.has(path)
    },

    pendingCount() {
      return pending.size
    },
  }
}

export interface HermesAuthCallbackContext {
  store: HermesAuthGrantStore
  /** Query values when the caller parsed them already; otherwise parsed from a `?` suffix on the path. */
  query?: Record<string, string | string[] | undefined>
  /** In-process grant delivery (the exchange step). The grant never enters the HTTP body. */
  onGrant?: (grant: HermesAuthGrant) => void | Promise<void>
  nowMs?: () => number
}

export interface HermesAuthCallbackResult {
  status: number
  body: unknown
  /** In-process grant for the wiring caller; must never be serialized onto the wire by the lead. */
  grant?: HermesAuthGrant
}

function normalizePath(path: string): string {
  const withoutQuery = (typeof path === "string" ? path : "").split("?")[0] ?? ""
  return withoutQuery.length > 1 && withoutQuery.endsWith("/") ? withoutQuery.slice(0, -1) : withoutQuery
}

function queryFrom(path: string, ctx: HermesAuthCallbackContext, body: unknown): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  const apply = (record: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === "string") out[key] = value
      else if (Array.isArray(value) && typeof value[0] === "string") out[key] = value[0]
    }
  }
  if (ctx.query !== undefined) apply(ctx.query as Record<string, unknown>)
  if (isRecord(body)) apply(body)
  const qIndex = typeof path === "string" ? path.indexOf("?") : -1
  if (qIndex >= 0) {
    const params = new URLSearchParams(path.slice(qIndex + 1))
    for (const [key, value] of params.entries()) if (out[key] === undefined) out[key] = value
  }
  return out
}

function openRouterStateFromPath(path: string): string | undefined {
  const prefix = `${HERMES_AUTH_OPENROUTER_PREFIX}/`
  if (!path.startsWith(prefix)) return undefined
  const rest = path.slice(prefix.length)
  if (rest === "" || rest.includes("/")) return undefined
  try {
    return decodeURIComponent(rest)
  } catch {
    return undefined
  }
}

/**
 * Loopback callback routes:
 *   GET /hermes/auth/callback?state=..&code=..
 *   GET /auth/callback?state=..&code=..          (Codex fixed redirect)
 *   GET /hermes/auth/openrouter/<state>?code=.. (nonce in path, S2-A03)
 * Returns undefined for paths this module does not own. A wrong
 * openrouter path segment is this module's 404 (never exchanged).
 */
export async function handleHermesAuthCallbackRoute(
  path: string,
  method: string,
  ctx: HermesAuthCallbackContext,
  body?: unknown,
): Promise<HermesAuthCallbackResult | undefined> {
  const normalized = normalizePath(path)
  const isKnownPath = KNOWN_PATHS.has(normalized) || ctx.store.hasPath(normalized) || normalized.startsWith(`${HERMES_AUTH_OPENROUTER_PREFIX}/`)
  if (!isKnownPath) return undefined
  const verb = typeof method === "string" ? method.toUpperCase() : ""
  if (verb !== "GET") return { status: 405, body: { error: "method not allowed" } }

  const query = queryFrom(path, ctx, body)
  const pathState = openRouterStateFromPath(normalized)
  const isOpenRouterPath = normalized.startsWith(`${HERMES_AUTH_OPENROUTER_PREFIX}/`) || normalized === HERMES_AUTH_OPENROUTER_PREFIX
  const state = pathState ?? query["state"]
  const code = query["code"]

  // Neutral cancellation (S2-A13): access_denied never disturbs existing accounts and spends nothing.
  if (query["error"] === "access_denied") {
    return { status: 200, body: { ok: false, cancelled: true, error: "access_denied" } }
  }
  if (isOpenRouterPath && pathState === undefined) {
    return { status: 404, body: { error: "not found" } }
  }
  if (state === undefined || state === "") {
    return { status: 400, body: { error: "auth callback refused: state required", code: "missing_state" } }
  }
  if (code === undefined || code === "") {
    return { status: 400, body: { error: "auth callback refused: code required", code: "missing_code" } }
  }
  const consumed = ctx.store.consume(state, code)
  if (!consumed.ok) {
    const status = consumed.code === "replayed_state" ? 409 : consumed.code === "expired_state" ? 410 : 400
    return { status, body: { error: consumed.error, code: consumed.code } }
  }
  try {
    await ctx.onGrant?.(consumed.grant)
  } catch {
    return { status: 500, body: { error: "internal error" } }
  }
  return {
    status: 200,
    body: { ok: true, received: true, flowId: consumed.grant.flowId, profileId: consumed.grant.profileId },
    grant: consumed.grant,
  }
}
