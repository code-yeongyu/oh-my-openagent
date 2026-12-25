import { existsSync } from "node:fs"
import { join } from "node:path"
import { atomicWriteJson, readJsonSafe } from "../kernel/dori-helpers.ts"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"
import { readSyncState, type SyncPhase } from "./sync-ceremonies.ts"

// mesh-vault microlith (DORI-COMPAT-PLAN sections 2.5 mesh-vault row, 5 K8,
// 7 W6 exit). License posture (DORI-LICENSE-GATE.md): doriterm is
// AGPL-3.0-only, so no doriterm code, constants, or state layout are copied
// here. This microlith is a ref registry only: secret VALUES are never
// accepted, stored, or returned by any tool. vault_write accepts a secretRef
// reference string (env:NAME or file:path grammar below), validates it, and
// retains only its kind; the ref target is never persisted by this index and
// never resolved by vault_read. Refusal messages never echo caller input.
//
// No local mesh-vault ref-validation module exists yet (the parallel
// messenger-token lane had not landed when this was written), so the grammar
// and literal-secret heuristic below are defined locally from the plan text:
// env:NAME or file:path references only, written by TTY CLI setup outside
// tools, values never tool results.
//
// State: <agentDir>/mesh/vault-index.json, mode 0600 via the kernel atomic
// writer, storing ONLY ref records {refId, kind, createdAt, updatedAt}.
// requires (mesh-roster, sync) are soft services: probed in ctx.services at
// call time and reported as labelled booleans, never init failures.
// restore_status is read-only enrollment state from those refs plus the sync
// ceremony state file; enroll/restore ceremonies refuse in-plugin with CLI
// guidance.

export const MESH_VAULT_TOOLS = ["vault_status", "vault_read", "vault_write", "restore_status"] as const
export const VAULT_INDEX_FILENAME = "vault-index.json" as const
export const VAULT_SECRET_REFUSAL =
  "secret refused in tool; pass a ref string (env:NAME or file:path) instead: secret values are never accepted, stored, or returned by tools; keep the value in the referenced store via the TTY CLI" as const
export const VAULT_WRITE_REFUSAL = VAULT_SECRET_REFUSAL
export const VAULT_INVALID_REFID_ERROR =
  "vault_write refused: refId must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}" as const
export const VAULT_NOT_FOUND_ERROR = "vault ref not found" as const
export const VAULT_INDEX_UNREADABLE_ERROR = "vault index unreadable" as const
export const RESTORE_CEREMONY_GUIDANCE =
  "restore enrollment is a TTY-only ceremony; run omo-port restore enroll in a terminal (restore_status is read-only and accepts no restore secret, action, or ceremony verb in-plugin)" as const
export const RESTORE_CEREMONY_REFUSAL = RESTORE_CEREMONY_GUIDANCE

export type VaultRefKind = "env" | "file"

export interface VaultRecord {
  refId: string
  kind: VaultRefKind
  createdAt: string
  updatedAt: string
}

export type VaultRefusalReason =
  | "secret_arg"
  | "literal_secret"
  | "invalid_ref"
  | "invalid_refId"
  | "invalid_kind"
  | "kind_mismatch"
  | "not_found"
  | "corrupt_index"
  | "write_failed"
  | "ceremony_refused"

export interface VaultRefusalResult {
  ok: false
  refused: true
  error: string
  reason: VaultRefusalReason
  guidance?: string
}

export interface VaultWriteResult {
  ok: true
  created: boolean
  refId: string
  kind: VaultRefKind
  createdAt: string
  updatedAt: string
}

export interface VaultReadResult extends VaultRecord {
  ok: true
  metadataOnly: true
}

export interface VaultStatus {
  ok: true
  agentDir: string
  indexPath: string
  present: boolean
  degraded: boolean
  degradedReasons: string[]
  count: number
  refIds: string[]
  records: VaultRecord[]
  skipped: number
  meshRosterPresent: boolean
  syncPresent: boolean
}

export type RestoreSyncStateStatus = "absent" | "ok" | "invalid"

export interface RestoreStatus {
  ok: true
  readOnly: true
  agentDir: string
  indexPath: string
  syncStatePath: string
  syncPresent: boolean
  meshRosterPresent: boolean
  syncStatePresent: boolean
  syncStateStatus: RestoreSyncStateStatus
  enrolled: boolean
  phase?: SyncPhase
  deviceID?: string
  syncCreatedAt?: string
  trustPinFingerprint?: string
  vaultRefCount: number
  degraded: boolean
  degradedReasons: string[]
  guidance: string
}

export interface MeshVaultDeps {
  /** Explicit agent dir; absent defaults to ctx.paths.agentDir. */
  agentDir?: string
  /** Explicit vault index path; absent defaults to <agentDir>/mesh/vault-index.json. */
  indexPath?: string
  /** Alias for indexPath. */
  vaultIndexPath?: string
  /** Explicit sync ceremony state path; absent defaults to <agentDir>/sync-state.json. */
  syncStatePath?: string
  /** Clock injection for deterministic timestamps in tests. */
  now?: () => string
}

export type MeshVaultFeatureDeps = MeshVaultDeps

/** Max total length of a secretRef string; anything longer reads as a literal value. */
export const VAULT_SECRET_REF_MAX_LENGTH = 256
/** Max length of a refId (grammar below allows 1 leading char plus 127 more). */
export const VAULT_REF_ID_MAX_LENGTH = 128

const ENV_REF_PATTERN = /^env:([A-Za-z_][A-Za-z0-9_]{0,127})$/
const FILE_REF_PATTERN = /^file:([^\s\u0000-\u001f\u007f]+)$/
const REF_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

// Key-like literal patterns. A value matching any of these is treated as a
// literal secret even when it also carries a ref-looking prefix.
const LITERAL_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /\bghp_[A-Za-z0-9]{8,}/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/,
  /\bAKIA[A-Z0-9]{12,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /^\s*Bearer\s+\S+/i,
  /^[0-9a-fA-F]{32,}$/,
  /^(?:[A-Za-z0-9+/=_-]{40,})$/,
]

const SECRET_KEY_MARKERS = ["token", "secret", "password", "passphrase", "phrase", "credential", "apikey", "privatekey", "accesskey"] as const
const CEREMONY_KEYS = ["action", "verb", "ceremony", "enroll", "restore"] as const
const MESH_ROSTER_SERVICE_KEYS = ["mesh-roster", "mesh-pairing", "mesh-pairing.status"] as const
const SYNC_SERVICE_KEYS = ["sync", "sync.engine", "sync.port", "sync.status"] as const

export function vaultIndexPath(agentDir: string): string {
  return join(agentDir, "mesh", VAULT_INDEX_FILENAME)
}

export function isVaultRefId(value: unknown): value is string {
  return typeof value === "string" && REF_ID_PATTERN.test(value)
}

function isVaultRefKind(value: unknown): value is VaultRefKind {
  return value === "env" || value === "file"
}

/**
 * Literal-secret heuristic, applied before grammar validation. A value is
 * literal-secret-like when any of these hold: it has no env:/file: ref
 * prefix, its length exceeds 256, or it matches a key-like pattern (private
 * key block, known token prefixes, bearer tokens, JWT shape, bare long hex
 * or opaque token bodies). Pure; never echoes the value anywhere.
 */
export function isLiteralSecretLike(value: string): boolean {
  if (typeof value !== "string") return true
  if (value.length > VAULT_SECRET_REF_MAX_LENGTH) return true
  if (!value.startsWith("env:") && !value.startsWith("file:")) return true
  return LITERAL_SECRET_PATTERNS.some((pattern) => pattern.test(value))
}

function parseFileRefPath(path: string): boolean {
  if (path === "" || path === "/" || path === "\\") return false
  if (path.startsWith("//")) return false
  if (path.includes("://")) return false
  if (path.includes("?") || path.includes("#")) return false
  if (path.startsWith("-")) return false
  const segments = path.split(/[\\/]+/)
  if (segments.some((segment) => segment === "..")) return false
  return true
}

/**
 * Validates a secretRef against the local ref grammar and returns its kind,
 * or undefined when the value does not parse. env:NAME takes a shell-style
 * env name; file:path takes a whitespace-free path with no URL scheme, no
 * query or fragment, and no parent-traversal segment. Only the kind is
 * returned: the ref target is deliberately not retained by this microlith.
 */
export function parseVaultSecretRef(value: unknown): VaultRefKind | undefined {
  if (typeof value !== "string" || value === "") return undefined
  if (ENV_REF_PATTERN.test(value)) return "env"
  const fileMatch = value.match(FILE_REF_PATTERN)
  if (fileMatch !== null && fileMatch[1] !== undefined && parseFileRefPath(fileMatch[1])) return "file"
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "")
}

/**
 * Scans tool args for secret-bearing keys (token/secret/password and kin),
 * following the account/relay RELAY_SECRET_REFUSAL precedent. The one
 * legitimate key, secretRef, is exempt at the top level; its value is still
 * grammar- and heuristic-validated by the caller. Values are never read
 * beyond key names, so nothing secret can be echoed from here.
 */
function hasSecretArgKey(args: unknown): boolean {
  const seen = new Set<object>()
  const visit = (value: unknown, depth: number, isTopLevel: boolean): boolean => {
    if (depth > 4) return false
    if (Array.isArray(value)) {
      if (seen.has(value)) return false
      seen.add(value)
      return value.some((item) => visit(item, depth + 1, false))
    }
    if (!isRecord(value)) return false
    if (seen.has(value)) return false
    seen.add(value)
    for (const key of Object.keys(value)) {
      const normalized = normalizeKey(key)
      if (isTopLevel && normalized === "secretref") continue
      if (SECRET_KEY_MARKERS.some((marker) => normalized.includes(marker))) return true
      if (visit(value[key], depth + 1, false)) return true
    }
    return false
  }
  return visit(args, 0, true)
}

function hasCeremonyKey(args: unknown): boolean {
  if (!isRecord(args)) return false
  return Object.keys(args).some((key) => (CEREMONY_KEYS as readonly string[]).includes(normalizeKey(key)))
}

function setService(ctx: FeatureContext | undefined, key: string, value: unknown): void {
  if (!ctx || typeof ctx !== "object") return
  const services = ctx.services
  if (services && typeof services.set === "function") services.set(key, value)
}

function servicePresent(ctx: FeatureContext | undefined, keys: readonly string[]): boolean {
  const services: unknown = ctx?.services
  if (!services || typeof services !== "object") return false
  for (const key of keys) {
    let value: unknown
    if (typeof (services as Record<string, unknown>)["get"] === "function") {
      value = (services as Map<string, unknown>).get(key)
    } else if (isRecord(services)) {
      value = services[key]
    }
    if (value !== undefined && value !== null) return true
  }
  return false
}

function refusal(error: string, reason: VaultRefusalReason, guidance?: string): VaultRefusalResult {
  return { ok: false, refused: true, error, reason, ...(guidance !== undefined ? { guidance } : {}) }
}

function secretArgRefusal(): VaultRefusalResult {
  return refusal(VAULT_SECRET_REFUSAL, "secret_arg")
}

function normalizeRecord(raw: unknown): VaultRecord | undefined {
  if (!isRecord(raw)) return undefined
  const refId = raw["refId"]
  const kind = raw["kind"]
  const createdAt = raw["createdAt"]
  const updatedAt = raw["updatedAt"]
  if (!isVaultRefId(refId)) return undefined
  if (!isVaultRefKind(kind)) return undefined
  if (typeof createdAt !== "string" || createdAt.trim() === "") return undefined
  if (typeof updatedAt !== "string" || updatedAt.trim() === "") return undefined
  // Allowlist: exactly the four stored fields survive, whatever else a
  // planted or hand-edited index entry carried.
  return { refId, kind, createdAt, updatedAt }
}

type IndexLoad =
  | { status: "missing"; records: VaultRecord[]; skipped: number }
  | { status: "ok"; records: VaultRecord[]; skipped: number }
  | { status: "corrupt"; records: VaultRecord[]; skipped: number }

function loadIndex(indexPath: string): IndexLoad {
  if (!existsSync(indexPath)) return { status: "missing", records: [], skipped: 0 }
  const parsed = readJsonSafe<unknown>(indexPath)
  if (!Array.isArray(parsed)) return { status: "corrupt", records: [], skipped: 0 }
  const byRefId = new Map<string, VaultRecord>()
  let skipped = 0
  for (const entry of parsed) {
    const record = normalizeRecord(entry)
    if (record === undefined || byRefId.has(record.refId)) {
      skipped += 1
      continue
    }
    byRefId.set(record.refId, record)
  }
  const records = [...byRefId.values()].sort((a, b) => (a.refId < b.refId ? -1 : a.refId > b.refId ? 1 : 0))
  return { status: "ok", records, skipped }
}

export function createMeshVaultFeature(deps: MeshVaultDeps = {}): MicroFeature {
  const now = deps.now ?? ((): string => new Date().toISOString())
  const stamp = (): string => {
    const value = now()
    return typeof value === "string" && value.trim() !== "" ? value : new Date().toISOString()
  }

  return defineFeature({
    name: "mesh-vault",
    apiVersion: 1,
    provides: ["mesh-vault"],
    requires: ["mesh-roster", "sync"],
    claims: { tools: [...MESH_VAULT_TOOLS] },
    init(ctx?: FeatureContext) {
      const resolveAgentDir = (): string => deps.agentDir ?? ctx?.paths?.agentDir ?? canonicalAgentDir()
      const resolveIndexPath = (): string => deps.indexPath ?? deps.vaultIndexPath ?? vaultIndexPath(resolveAgentDir())
      const resolveSyncStatePath = (): string => deps.syncStatePath ?? join(resolveAgentDir(), "sync-state.json")

      async function vaultStatus(): Promise<VaultStatus> {
        const agentDir = resolveAgentDir()
        const indexPath = resolveIndexPath()
        const loaded = loadIndex(indexPath)
        const degradedReasons: string[] = []
        if (loaded.status === "corrupt") {
          degradedReasons.push(`degraded: ${VAULT_INDEX_UNREADABLE_ERROR} at ${indexPath}; reporting empty`)
        }
        if (loaded.skipped > 0) {
          degradedReasons.push(`degraded: vault index has ${loaded.skipped} unreadable record(s); skipped`)
        }
        return {
          ok: true,
          agentDir,
          indexPath,
          present: loaded.status !== "missing",
          degraded: degradedReasons.length > 0,
          degradedReasons,
          count: loaded.records.length,
          refIds: loaded.records.map((record) => record.refId),
          records: loaded.records,
          skipped: loaded.skipped,
          meshRosterPresent: servicePresent(ctx, MESH_ROSTER_SERVICE_KEYS),
          syncPresent: servicePresent(ctx, SYNC_SERVICE_KEYS),
        }
      }

      async function vaultRead(args: Record<string, unknown>): Promise<VaultReadResult | VaultRefusalResult> {
        if (hasSecretArgKey(args)) return secretArgRefusal()
        const refId = args["refId"]
        if (!isVaultRefId(refId)) return refusal(VAULT_INVALID_REFID_ERROR, "invalid_refId")
        const loaded = loadIndex(resolveIndexPath())
        if (loaded.status === "corrupt") return refusal(VAULT_INDEX_UNREADABLE_ERROR, "corrupt_index")
        const record = loaded.records.find((entry) => entry.refId === refId)
        if (record === undefined) return refusal(VAULT_NOT_FOUND_ERROR, "not_found")
        return { ok: true, metadataOnly: true, ...record }
      }

      async function vaultWrite(args: Record<string, unknown>): Promise<VaultWriteResult | VaultRefusalResult> {
        if (hasSecretArgKey(args)) return secretArgRefusal()
        const refId = args["refId"]
        if (!isVaultRefId(refId)) return refusal(VAULT_INVALID_REFID_ERROR, "invalid_refId")

        const kindArg = args["kind"]
        if (kindArg !== undefined && !isVaultRefKind(kindArg)) {
          return refusal("vault_write refused: kind must be env or file when given", "invalid_kind")
        }

        const secretRef = args["secretRef"]
        if (typeof secretRef !== "string" || secretRef === "") return refusal(VAULT_SECRET_REFUSAL, "invalid_ref")
        if (isLiteralSecretLike(secretRef)) return refusal(VAULT_SECRET_REFUSAL, "literal_secret")
        const kind = parseVaultSecretRef(secretRef)
        if (kind === undefined) return refusal(VAULT_SECRET_REFUSAL, "invalid_ref")
        if (kindArg !== undefined && kindArg !== kind) {
          return refusal("vault_write refused: kind does not match the secretRef prefix (env: or file:)", "kind_mismatch")
        }

        const indexPath = resolveIndexPath()
        const loaded = loadIndex(indexPath)
        if (loaded.status === "corrupt") return refusal(VAULT_INDEX_UNREADABLE_ERROR, "corrupt_index")

        const existing = loaded.records.find((entry) => entry.refId === refId)
        const at = stamp()
        const record: VaultRecord = {
          refId,
          kind,
          createdAt: existing !== undefined ? existing.createdAt : at,
          updatedAt: at,
        }
        const next = existing !== undefined
          ? loaded.records.map((entry) => (entry.refId === refId ? record : entry))
          : [...loaded.records, record].sort((a, b) => (a.refId < b.refId ? -1 : a.refId > b.refId ? 1 : 0))
        try {
          atomicWriteJson(indexPath, next, { mode: 0o600 })
        } catch {
          return refusal("vault write failed", "write_failed")
        }
        return { ok: true, created: existing === undefined, ...record }
      }

      async function restoreStatus(args: Record<string, unknown>): Promise<RestoreStatus | VaultRefusalResult> {
        if (hasCeremonyKey(args)) return refusal(RESTORE_CEREMONY_REFUSAL, "ceremony_refused", RESTORE_CEREMONY_GUIDANCE)
        if (hasSecretArgKey(args)) return secretArgRefusal()

        const agentDir = resolveAgentDir()
        const syncStatePath = resolveSyncStatePath()
        const degradedReasons: string[] = []

        let syncStateStatus: RestoreSyncStateStatus = "absent"
        let enrolled = false
        let phase: SyncPhase | undefined
        let deviceID: string | undefined
        let syncCreatedAt: string | undefined
        let trustPinFingerprint: string | undefined
        try {
          const read = readSyncState(syncStatePath)
          syncStateStatus = read.kind
          if (read.kind === "ok") {
            phase = read.state.phase
            deviceID = read.state.deviceID
            syncCreatedAt = read.state.createdAt
            trustPinFingerprint = read.state.trustPinFingerprint
            enrolled = read.state.phase === "approved" || read.state.phase === "recovered"
          } else if (read.kind === "invalid") {
            degradedReasons.push(`degraded: sync state unreadable at ${syncStatePath}`)
          }
        } catch {
          syncStateStatus = "invalid"
          degradedReasons.push(`degraded: sync state unreadable at ${syncStatePath}`)
        }

        const loaded = loadIndex(resolveIndexPath())
        if (loaded.status === "corrupt") {
          degradedReasons.push(`degraded: ${VAULT_INDEX_UNREADABLE_ERROR}; vault ref count unavailable`)
        }

        return {
          ok: true,
          readOnly: true,
          agentDir,
          indexPath: resolveIndexPath(),
          syncStatePath,
          syncPresent: servicePresent(ctx, SYNC_SERVICE_KEYS),
          meshRosterPresent: servicePresent(ctx, MESH_ROSTER_SERVICE_KEYS),
          syncStatePresent: syncStateStatus !== "absent",
          syncStateStatus,
          enrolled,
          ...(phase !== undefined ? { phase } : {}),
          ...(deviceID !== undefined ? { deviceID } : {}),
          ...(syncCreatedAt !== undefined ? { syncCreatedAt } : {}),
          ...(trustPinFingerprint !== undefined ? { trustPinFingerprint } : {}),
          vaultRefCount: loaded.records.length,
          degraded: degradedReasons.length > 0,
          degradedReasons,
          guidance: RESTORE_CEREMONY_GUIDANCE,
        }
      }

      setService(ctx, "mesh-vault", { status: vaultStatus, read: vaultRead, write: vaultWrite, restoreStatus })
      setService(ctx, "mesh-vault.status", { status: vaultStatus })

      const vaultStatusTool: V1ToolDefinition = {
        description:
          "Report the vault index summary (read-only): count, refIds, and ref metadata (kind and timestamps) from <agentDir>/mesh/vault-index.json when present, plus labelled mesh-roster/sync service presence probed at call time. Secret values and ref targets never appear in the result; a missing index reports present:false, a corrupt index reports degraded:true.",
        args: {},
        async execute() {
          return vaultStatus()
        },
      }

      const vaultReadTool: V1ToolDefinition = {
        description:
          "Return vault ref METADATA ONLY for one refId (kind and created/updated timestamps). This tool NEVER resolves, reads, or returns the secret value or its ref target; secret values stay in the referenced store (env var or token file) and are never accepted, stored, or returned by tools. Takes {refId}.",
        args: { refId: { type: "string" } },
        async execute(args) {
          return vaultRead(args)
        },
      }

      const vaultWriteTool: V1ToolDefinition = {
        description:
          "Register a secret REFERENCE under a refId. secretRef must be a ref string: env:NAME or file:path (validated grammar; literal secret-looking values are refused and never echoed). Only {refId, kind, createdAt, updatedAt} are stored in the 0600 vault index; the ref target is not persisted here and the secret value is never accepted. Rewriting a refId updates kind and updatedAt. Takes {refId, secretRef, kind?} where kind, when given, must match the ref prefix.",
        args: { refId: { type: "string" }, secretRef: { type: "string" }, kind: { type: "string" } },
        async execute(args) {
          return vaultWrite(args)
        },
      }

      const restoreStatusTool: V1ToolDefinition = {
        description:
          "Report read-only restore enrollment state: sync service and mesh-roster presence probed at call time (labelled, never an init failure), sync ceremony state phase/device when enrolled, and the vault ref count. Enroll and restore ceremonies refuse in-plugin: run omo-port restore enroll in a terminal. No secret material is accepted or returned.",
        args: {},
        async execute(args) {
          return restoreStatus(args)
        },
      }

      return {
        tools: {
          vault_status: vaultStatusTool,
          vault_read: vaultReadTool,
          vault_write: vaultWriteTool,
          restore_status: restoreStatusTool,
        },
      }
    },
  })
}
