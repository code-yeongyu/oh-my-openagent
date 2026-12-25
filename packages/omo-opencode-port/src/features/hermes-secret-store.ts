// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` hermes_secret_port/ (scoped secret
// store contract: agent > owner > tenant, local backend implements the
// agent level only, pin/admin authz refused before any read) +
// hermes_cli/_secrets_common.py + agent/redact_credential_stores.py
// (S8-S01..S04, S07, S11, S12 in
// .omo/plans/omo-opencode-port/research/hermes/08-licenses-tests-security.md
// section 8). Startup secret-source registry (Bitwarden/1Password/user
// command, S8-S03) is deliberately NOT copied this wave: the port's
// argv-only spawn discipline forbids the user-command shell shape, so
// sources beyond env:/file:/keystore: land as a later wave behind an
// explicit ledger note.
//
// Single resolver for the Hermes substrate: this module is the ONLY
// place a Hermes secret VALUE can be obtained, and only by internal
// (in-process, trusted) callers. Reused substrate, never duplicated:
//   - ref grammar + literal-secret heuristic: mesh-vault.ts
//     (parseVaultSecretRef, isLiteralSecretLike), the vault hygiene
//     precedent (metadata-only tool surface, values never stored).
//   - file loading (exact 0600, owner-uid, non-symlink regular file,
//     single-descriptor lstat+fstat+read): messenger-token.ts
//     (loadTokenFromRef, loadTokenFile, configuredRefStatus). The
//     kernel (src/kernel/config.ts) exports NO secret-ref resolver, so
//     the feature-level loader is the reused validator instead.
//   - OS keystore seam: account.ts AccountSecretApi (the Bun.secrets
//     shaped port account-core reads through).
//   - desktop-reserved refusal: kernel/paths.ts isDesktopReserved.
//
// Ref grammar: env:NAME | file:<path> | keystore:<service>/<name>.
// Literal secret-looking values (no prefix, key-like patterns, >256
// chars) are refused WITHOUT echoing the input. `~/.omo/desktop*`
// targets are refused literally. Values never appear in argv, logs, or
// any result other than the internal resolve() return to the direct
// caller; the tool/CLI-facing surface (describe) returns metadata only
// (exists/configured, kind, valid, scope level) and never reads a file
// value.

import { isDesktopReserved } from "../kernel/paths.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { AccountSecretApi } from "./account.ts"
import { parseVaultSecretRef, isLiteralSecretLike } from "./mesh-vault.ts"
import {
  configuredRefStatus,
  isLiteralTokenLike,
  loadTokenFromRef,
  resolveTokenRef,
  type TokenFileDeps,
  type TokenRef,
} from "./messenger-token.ts"

export type HermesSecretRefKind = "env" | "file" | "keystore"

/** Scope levels from the Hermes scoped-store contract (S8-S01). The local backend implements `agent` only. */
export type HermesSecretScopeLevel = "agent" | "owner" | "tenant"

export type HermesSecretRef =
  | { kind: "env"; name: string; ref: string }
  | { kind: "file"; path: string; ref: string }
  | { kind: "keystore"; service: string; name: string; ref: string }

export type HermesSecretRefusalCode =
  | "literal_secret_refused"
  | "invalid_ref"
  | "desktop_reserved_refused"
  | "keystore_unavailable"
  | "scope_refused"
  | "not_found"
  | "empty_value"
  | "unreadable"

export interface HermesSecretRefusal {
  ok: false
  code: HermesSecretRefusalCode
  error: string
  hint: string
  kind?: HermesSecretRefKind
}

export type HermesSecretParseResult =
  | { ok: true; ref: HermesSecretRef }
  | HermesSecretRefusal

/** Metadata-only view: safe for tool/CLI/daemon surfaces. Never carries a value. */
export interface HermesSecretMetadata {
  ok: true
  metadataOnly: true
  kind: HermesSecretRefKind
  /** The ref string for env/file refs (a reference, not a value). For keystore refs the service/name is part of the reference grammar. */
  ref: string
  valid: true
  configured: boolean
  exists: boolean
  /** Local backend scope level this ref resolves at. */
  scope: "agent"
}

export type HermesSecretMetadataResult = HermesSecretMetadata | HermesSecretRefusal

export type HermesSecretResolveResult =
  | { ok: true; kind: HermesSecretRefKind; value: string }
  | HermesSecretRefusal

export interface HermesSecretStoreDeps {
  env?: NodeJS.ProcessEnv
  /** Injectable fs seam forwarded to the messenger-token loader. */
  fs?: TokenFileDeps
  /** Exact permission bits required for file refs; defaults to 0600 via the loader. */
  expectedMode?: number
  /** OS keystore port (account.ts seam). Absent defaults to Bun.secrets when present, else honest unavailable. */
  keystore?: AccountSecretApi | null
  home?: string
}

const KEYSTORE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function refusal(code: HermesSecretRefusalCode, error: string, hint: string, kind?: HermesSecretRefKind): HermesSecretRefusal {
  return { ok: false, code, error, hint, ...(kind !== undefined ? { kind } : {}) }
}

function isDesktopPath(path: string): boolean {
  if (isDesktopReserved(path)) return true
  // Literal ~/.omo/desktop* spelling, including a tilde that was never
  // expanded and a trailing-slash form the segment check already covers.
  const lower = path.toLowerCase()
  return lower.includes("/.omo/desktop") || lower.startsWith("~/.omo/desktop") || lower === ".omo/desktop"
}

function defaultKeystore(): AccountSecretApi | null {
  const secrets = (globalThis as { Bun?: { secrets?: AccountSecretApi } }).Bun?.secrets
  return secrets ?? null
}

/**
 * Parses a Hermes secret ref. env:/file: refs are cross-checked with the
 * mesh-vault grammar AND the messenger-token resolver (both must agree);
 * keystore: refs take `<service>/<name>`. A literal secret-looking value
 * is refused with code literal_secret_refused and the input is never
 * echoed. Desktop-reserved file targets refuse before any fs access.
 */
export function parseHermesSecretRef(value: unknown): HermesSecretParseResult {
  if (typeof value !== "string" || value.trim() === "") {
    return refusal("invalid_ref", "secret ref is empty", "Pass a ref: env:NAME, file:<path>, or keystore:<service>/<name>.")
  }
  if (value.startsWith("keystore:")) {
    const rest = value.slice("keystore:".length)
    const parts = rest.split("/")
    if (parts.length !== 2 || !KEYSTORE_NAME_RE.test(parts[0] ?? "") || !KEYSTORE_NAME_RE.test(parts[1] ?? "")) {
      return refusal(
        "invalid_ref",
        "secret ref keystore: target is invalid",
        "Use keystore:<service>/<name> with each part matching [A-Za-z0-9][A-Za-z0-9._-]{0,127}.",
        "keystore",
      )
    }
    // mesh-vault's heuristic refuses every non env:/file: prefix by
    // construction, so keystore: refs use the messenger-token literal
    // check (key-like patterns, opaque bodies, length ceiling) instead.
    if (isLiteralTokenLike(value)) {
      return refusal("literal_secret_refused", "secret value refused in ref position", "Pass a ref, never a literal secret value.", "keystore")
    }
    return { ok: true, ref: { kind: "keystore", service: parts[0]!, name: parts[1]!, ref: value } }
  }
  if (isLiteralSecretLike(value)) {
    return refusal(
      "literal_secret_refused",
      "secret value refused in ref position",
      "Pass a ref instead: env:NAME, file:<path>, or keystore:<service>/<name>; keep the value in that store.",
    )
  }
  const vaultKind = parseVaultSecretRef(value)
  if (vaultKind === undefined) {
    return refusal("invalid_ref", "secret ref is invalid", "Pass a ref: env:NAME or file:<path> with a sane path.")
  }
  let tokenRef: TokenRef
  try {
    tokenRef = resolveTokenRef(value)
  } catch {
    return refusal("invalid_ref", "secret ref is invalid", "Pass a ref: env:NAME or file:<path> with a sane path.", vaultKind)
  }
  if (tokenRef.kind === "env") {
    if (vaultKind !== "env") return refusal("invalid_ref", "secret ref is invalid", "env: refs must name one environment variable.")
    return { ok: true, ref: { kind: "env", name: tokenRef.name, ref: value } }
  }
  if (isDesktopPath(tokenRef.path)) {
    return refusal(
      "desktop_reserved_refused",
      "secret ref refused: target is under ~/.omo/desktop* (OmO desktop app data)",
      "Point the ref at a file outside the desktop-reserved ~/.omo/desktop* tree.",
      "file",
    )
  }
  return { ok: true, ref: { kind: "file", path: tokenRef.path, ref: value } }
}

/**
 * Scope admission (S8-S01/S02): the local backend serves the `agent`
 * level only; owner/tenant (and any pin/admin-shaped level) refuse
 * before any read. Pure; never touches a store.
 */
export function hermesSecretScopeAllowed(level: unknown): { allowed: boolean; scope: HermesSecretScopeLevel | "unknown"; error?: string } {
  if (level === undefined || level === "agent") return { allowed: true, scope: "agent" }
  if (level === "owner" || level === "tenant") {
    return { allowed: false, scope: level, error: `secret scope refused: local backend implements the agent level only, not ${level}` }
  }
  return { allowed: false, scope: "unknown", error: "secret scope refused: unknown scope level" }
}

async function keystoreGet(deps: HermesSecretStoreDeps, service: string, name: string): Promise<string | null | undefined> {
  const store = deps.keystore !== undefined ? deps.keystore : defaultKeystore()
  if (store === null) return undefined
  try {
    return await store.get({ service, name })
  } catch {
    return undefined
  }
}

/**
 * Metadata-only description of a ref: kind, validity, configured/exists
 * posture, and nothing else. For env refs this checks presence without
 * returning the value; for file refs it runs the loader's lstat-only
 * status (regular file, owner uid, exact mode) with no open/read; for
 * keystore refs it probes presence and discards the value. An invalid
 * or literal-looking ref is redacted, never echoed.
 */
export async function describeHermesSecret(
  value: unknown,
  deps: HermesSecretStoreDeps = {},
  scopeLevel?: unknown,
): Promise<HermesSecretMetadataResult> {
  const scope = hermesSecretScopeAllowed(scopeLevel)
  if (!scope.allowed) {
    return refusal("scope_refused", scope.error ?? "secret scope refused", "Request the agent scope; owner/tenant levels are not served by the local backend.")
  }
  const parsed = parseHermesSecretRef(value)
  if (!parsed.ok) return parsed
  const ref = parsed.ref
  if (ref.kind === "env") {
    const env = deps.env ?? process.env
    const raw = env[ref.name]
    const configured = raw !== undefined && raw.trim() !== ""
    return { ok: true, metadataOnly: true, kind: "env", ref: ref.ref, valid: true, configured, exists: configured, scope: "agent" }
  }
  if (ref.kind === "file") {
    const rows = configuredRefStatus([ref.ref], deps.env ?? process.env, {
      ...(deps.expectedMode !== undefined ? { expectedMode: deps.expectedMode } : {}),
      ...(deps.fs !== undefined ? { fs: deps.fs } : {}),
    })
    const row = rows[0]
    const configured = row !== undefined && row.configured === true && row.invalid !== true
    return { ok: true, metadataOnly: true, kind: "file", ref: ref.ref, valid: true, configured, exists: configured, scope: "agent" }
  }
  const probed = await keystoreGet(deps, ref.service, ref.name)
  if (probed === undefined) {
    return { ok: true, metadataOnly: true, kind: "keystore", ref: ref.ref, valid: true, configured: false, exists: false, scope: "agent" }
  }
  const configured = probed !== null && probed.trim() !== ""
  return { ok: true, metadataOnly: true, kind: "keystore", ref: ref.ref, valid: true, configured, exists: configured, scope: "agent" }
}

/**
 * THE internal resolver. Returns the secret value to the direct
 * in-process caller only; every failure is a sanitized refusal carrying
 * no input, no underlying error text, and no value. Resolving is
 * idempotent: the same ref against unchanged stores returns the same
 * value, and nothing is cached or mutated. File refs delegate to the
 * messenger-token loader (exact 0600, owner uid, non-symlink, regular
 * file, one trailing newline trimmed). Never call this from a tool,
 * CLI print path, or daemon wire handler: those surfaces use
 * describeHermesSecret.
 */
export async function resolveHermesSecret(
  value: unknown,
  deps: HermesSecretStoreDeps = {},
  scopeLevel?: unknown,
): Promise<HermesSecretResolveResult> {
  const scope = hermesSecretScopeAllowed(scopeLevel)
  if (!scope.allowed) {
    return refusal("scope_refused", scope.error ?? "secret scope refused", "Request the agent scope; owner/tenant levels are not served by the local backend.")
  }
  const parsed = parseHermesSecretRef(value)
  if (!parsed.ok) return parsed
  const ref = parsed.ref
  if (ref.kind === "keystore") {
    const store = deps.keystore !== undefined ? deps.keystore : defaultKeystore()
    if (store === null) {
      return refusal("keystore_unavailable", "no OS keystore available", "Use an env: or file: ref, or run where Bun.secrets / an account keystore port is available.", "keystore")
    }
    let got: string | null
    try {
      got = await store.get({ service: ref.service, name: ref.name })
    } catch {
      return refusal("unreadable", "keystore entry could not be read", "Check the keystore entry exists for this service and name.", "keystore")
    }
    if (got === null || got === undefined || got.trim() === "") {
      return refusal("not_found", "keystore entry not found or empty", "Store the value in the keystore under this service and name.", "keystore")
    }
    return { ok: true, kind: "keystore", value: got }
  }
  try {
    const secret = loadTokenFromRef(ref.ref, deps.env ?? process.env, {
      ...(deps.expectedMode !== undefined ? { expectedMode: deps.expectedMode } : {}),
      ...(deps.fs !== undefined ? { fs: deps.fs } : {}),
    })
    if (secret.trim() === "") {
      return refusal("empty_value", "secret value is empty", "Store a non-empty value behind the ref.", ref.kind)
    }
    return { ok: true, kind: ref.kind, value: secret }
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (code === "token_env_not_found" || code === "token_env_empty" || code === "token_file_not_found") {
      return refusal("not_found", "secret ref target not found or empty", "Create the referenced env var or token file, then retry.", ref.kind)
    }
    return refusal("unreadable", "secret ref target could not be read as a valid secret file", "Use a regular 0600 file owned by the current user, or an env: ref.", ref.kind)
  }
}

export function parseHermesSecretStoreConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export interface HermesSecretStoreFeatureDeps extends HermesSecretStoreDeps {}

/**
 * hermes-secret-store microlith (services-only, zero tools this wave).
 * Provides `hermes-secrets`: internal `resolve` for trusted in-process
 * callers and metadata-only `describe` for tool/CLI/daemon surfaces.
 * Service registration is the exposure; there is deliberately no tool
 * that can return a value.
 */
export function createHermesSecretStoreFeature(deps: HermesSecretStoreFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-secret-store",
    apiVersion: 1,
    provides: ["hermes-secrets"],
    configSchema: { parse: parseHermesSecretStoreConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        parse: (value: unknown) => parseHermesSecretRef(value),
        describe: (value: unknown, scopeLevel?: unknown) => describeHermesSecret(value, deps, scopeLevel),
        scopeAllowed: (level: unknown) => hermesSecretScopeAllowed(level),
        /** Internal callers only. Never wire to a tool result, argv, log, or wire response. */
        resolve: (value: unknown, scopeLevel?: unknown) => resolveHermesSecret(value, deps, scopeLevel),
      }
      ctx.services.set("hermes-secrets", service)
      ctx.log("hermes-secrets ready", {})
      return {}
    },
  })
}
