// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Loopback secret-scope route for gateway children (Phase-1 W1 daemon
// piece; S8-S07 multiplex secret scope in
// .omo/plans/omo-opencode-port/research/hermes/08-licenses-tests-security.md
// section 8: per-profile scoped reads fail closed instead of falling
// back to ambient env, profiles cannot read each other's keys).
//
// Shape mirrors src/daemon/dori-timers.ts handleDoriDaemonRoute:
// (path, method, ctx, body?) -> { status, body } | undefined, where
// undefined means "not my path, fall through" and known paths with the
// wrong method answer the server.ts 405 shape. The integrator wires
// this in src/daemon/server.ts after its 1 MB body cap + JSON parse,
// exactly like the dori/push routes; the daemon bind stays loopback.
//
// HARD RULE: no secret VALUE ever crosses this wire. Both routes answer
// metadata only (kind/valid/configured/exists/scope). A request that
// asks for a value, or carries a literal secret-looking ref, is refused
// without echoing the input.

import type { AccountSecretApi } from "../features/account.ts"
import { isLiteralSecretLike } from "../features/mesh-vault.ts"
import {
  describeHermesSecret,
  hermesSecretScopeAllowed,
  type HermesSecretStoreDeps,
} from "../features/hermes-secret-store.ts"

export interface HermesSecretsRouteContext extends HermesSecretStoreDeps {
  /** POST body when the caller does not pass the body argument (dori-route symmetry). */
  body?: unknown
}

export interface HermesSecretsRouteResult {
  status: number
  body: unknown
}

export const HERMES_SECRETS_CHECK_PATH = "/hermes/secrets/check" as const
export const HERMES_SECRETS_SCOPE_PATH = "/hermes/secrets/scope" as const

const KNOWN_PATHS: ReadonlySet<string> = new Set([HERMES_SECRETS_CHECK_PATH, HERMES_SECRETS_SCOPE_PATH])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function normalizeRoutePath(path: string): string {
  const withoutQuery = (typeof path === "string" ? path : "").split("?")[0] ?? ""
  return withoutQuery.length > 1 && withoutQuery.endsWith("/") ? withoutQuery.slice(0, -1) : withoutQuery
}

function methodNotAllowed(): HermesSecretsRouteResult {
  return { status: 405, body: { error: "method not allowed" } }
}

function badRequest(message: string): HermesSecretsRouteResult {
  return { status: 400, body: { error: message } }
}

function refFromBody(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined
  const ref = body["ref"]
  return typeof ref === "string" && ref !== "" ? ref : undefined
}

async function handleCheck(ctx: HermesSecretsRouteContext, bodyArg: unknown): Promise<HermesSecretsRouteResult> {
  const body = bodyArg !== undefined ? bodyArg : ctx.body
  if (!isRecord(body)) return badRequest("body must be an object with ref")
  const ref = refFromBody(body)
  if (ref === undefined) return badRequest("body.ref is required")
  if (isLiteralSecretLike(ref)) {
    return badRequest("refused: pass a ref (env:NAME, file:<path>, or keystore:<service>/<name>), never a literal secret value")
  }
  const described = await describeHermesSecret(ref, ctx, body["scope"])
  if (!described.ok) {
    return {
      status: described.code === "desktop_reserved_refused" || described.code === "scope_refused" ? 403 : 400,
      body: { error: described.error, code: described.code },
    }
  }
  return {
    status: 200,
    body: {
      ok: true,
      metadataOnly: true,
      kind: described.kind,
      ref: described.ref,
      valid: described.valid,
      configured: described.configured,
      exists: described.exists,
      scope: described.scope,
    },
  }
}

async function handleScope(ctx: HermesSecretsRouteContext, bodyArg: unknown): Promise<HermesSecretsRouteResult> {
  const body = bodyArg !== undefined ? bodyArg : ctx.body
  if (!isRecord(body)) return badRequest("body must be an object with ref and scope")
  const ref = refFromBody(body)
  if (ref === undefined) return badRequest("body.ref is required")
  if (isLiteralSecretLike(ref)) {
    return badRequest("refused: pass a ref (env:NAME, file:<path>, or keystore:<service>/<name>), never a literal secret value")
  }
  const scope = hermesSecretScopeAllowed(body["scope"])
  if (!scope.allowed) {
    return {
      status: 403,
      body: {
        ok: false,
        allowed: false,
        metadataOnly: true,
        scope: scope.scope,
        error: scope.error ?? "secret scope refused",
      },
    }
  }
  const described = await describeHermesSecret(ref, ctx, body["scope"])
  if (!described.ok) {
    return {
      status: described.code === "desktop_reserved_refused" ? 403 : 400,
      body: { error: described.error, code: described.code },
    }
  }
  return {
    status: 200,
    body: {
      ok: true,
      allowed: true,
      metadataOnly: true,
      kind: described.kind,
      ref: described.ref,
      configured: described.configured,
      exists: described.exists,
      scope: described.scope,
    },
  }
}

/**
 * Handles the Hermes secret-scope routes. Returns undefined for any
 * path this module does not own so the integrator can fall through.
 * Routes:
 *   POST /hermes/secrets/check  body { ref, scope? } -> metadata only
 *   POST /hermes/secrets/scope  body { ref, scope? } -> scope admission + metadata only
 * Signature mirrors handleDoriDaemonRoute; async because keystore
 * presence probes are async (values are discarded, never returned).
 * Integrator wiring in server.ts handleRequest, after the body cap:
 *   const routed = await handleHermesSecretsDaemonRoute(path, method, { ... }, parsedBody)
 *   if (routed !== undefined) return jsonResponse(routed.body, routed.status)
 */
export async function handleHermesSecretsDaemonRoute(
  path: string,
  method: string,
  ctx: HermesSecretsRouteContext,
  body?: unknown,
): Promise<HermesSecretsRouteResult | undefined> {
  const normalizedPath = normalizeRoutePath(path)
  if (!KNOWN_PATHS.has(normalizedPath)) return undefined
  const normalizedMethod = typeof method === "string" ? method.toUpperCase() : ""
  if (normalizedMethod !== "POST") return methodNotAllowed()
  try {
    if (normalizedPath === HERMES_SECRETS_CHECK_PATH) return await handleCheck(ctx, body)
    return await handleScope(ctx, body)
  } catch {
    return { status: 500, body: { error: "internal error" } }
  }
}

export type { AccountSecretApi }
