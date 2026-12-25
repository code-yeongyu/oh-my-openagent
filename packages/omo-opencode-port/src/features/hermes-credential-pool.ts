// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/credential_pool/ (entries,
// pool, providers, seeding, logins) + agent/credential_pool_*.py
// (selection, bound_refresh, errors, model_cooldowns, plugin, admin,
// timestamps) + agent/credential_persistence.py (S2-K01..K15 in
// .omo/plans/omo-opencode-port/research/hermes/02-providers-auth.md
// section 3). No Hermes code copied.
//
// Custody inversion vs the Hermes store (deliberate, plan section 4):
// pool rows here store secret REFS only (env:/file:/keystore:), never
// values. Values are resolved at use-time through the W1
// hermes-secret-store resolver. The one exception shape is a borrowed
// row handed in with token-shaped fields: sanitizing strips them to a
// sha256 fingerprint (K13) before anything reaches disk.
//
// Lock order (K06, one order everywhere): the in-process pool mutex is
// outer, the credentials file lock (`{dataDir}/hermes/credentials.lock`,
// atomic create via the kernel loop lock) is inner, and the disk write
// happens inside both. A single-use refresh grant is spent exactly
// once: the bound entry's generation is checked inside the locks, the
// injected POST runs holding them, and peers re-reading the row after
// the write adopt the rotated ref instead of POSTing again.

import { createHash } from "node:crypto"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { acquireLoopLock, atomicWriteJson, readJsonSafe } from "../kernel/dori-helpers.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { classifyHermesEnvName } from "./hermes-env.ts"
import { hermesRootDir } from "./hermes-profiles.ts"
import { HERMES_PROVIDER_PROFILES } from "./hermes-provider-profiles.ts"
import { parseHermesSecretRef, resolveHermesSecret, type HermesSecretStoreDeps } from "./hermes-secret-store.ts"

export const HERMES_POOL_STRATEGIES = ["fill_first", "round_robin", "random", "least_used"] as const
export type HermesPoolStrategy = (typeof HERMES_POOL_STRATEGIES)[number]

export type HermesPoolEntryStatus = "active" | "exhausted" | "dead"
export type HermesCooldownKind = "window" | "quota" | "transient" | "entitlement"

export interface HermesPoolModelCooldown {
  untilMs: number
  kind: HermesCooldownKind
  errorCode?: number
}

export interface HermesPoolEntry {
  id: string
  profileId: string
  /** Secret ref (env:NAME / file:<path> / keystore:<svc>/<name>) or an opaque borrowed-source label. Never a value. */
  accountRef: string
  label?: string
  priority: number
  authType?: string
  source: string
  singleUseRefresh?: boolean
  /** Monotonic grant generation; peer adoption only ever moves it forward. */
  generation: number
  status: HermesPoolEntryStatus
  useCount: number
  lastUsedAtMs?: number
  lastStatusAtMs?: number
  lastErrorCode?: number
  failureReason?: string
  cooldownKind?: HermesCooldownKind
  transientStrikes?: number
  transientAtMs?: number
  resetAtMs?: number
  modelCooldowns: Record<string, HermesPoolModelCooldown>
  secretFingerprint?: string
  updatedAtMs?: number
}

export type HermesPoolRefusalCode =
  | "unknown_entry"
  | "unknown_profile"
  | "literal_secret_refused"
  | "no_available_entry"
  | "lock_busy"
  | "refresh_failed"
  | "invalid_entry"

export interface HermesPoolRefusal {
  ok: false
  code: HermesPoolRefusalCode
  error: string
  hint: string
}

export type HermesPoolResult<T> = { ok: true; value: T } | HermesPoolRefusal

function refusal(code: HermesPoolRefusalCode, error: string, hint: string): HermesPoolRefusal {
  return { ok: false, code, error, hint }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** sha256 fingerprint (first 16 hex) of a ref or sanitized value. Fingerprints only; the input is never stored. */
export function hermesSecretFingerprint(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 16)}`
}

const SECRET_FIELD_MARKERS = ["token", "secret", "password", "api_key", "apikey", "credential", "private_key"] as const

function isSecretShapedField(key: string): boolean {
  const lower = key.toLowerCase()
  return SECRET_FIELD_MARKERS.some((marker) => lower.includes(marker))
}

/**
 * Disk-boundary sanitization (S2-K13): any secret-shaped payload field
 * on a borrowed row is replaced by a fingerprint and dropped from the
 * persisted row; ref-shaped account refs and safe metadata survive.
 * Pure; returns a fresh record.
 */
export function sanitizeHermesCredentialRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    if (isSecretShapedField(key) && key !== "secretFingerprint" && key !== "secret_fingerprint") {
      if (typeof value === "string" && value !== "") out["secretFingerprint"] = hermesSecretFingerprint(value)
      continue
    }
    out[key] = value
  }
  return out
}

function isRefShaped(value: string): boolean {
  return parseHermesSecretRef(value).ok
}

function cloneEntry(entry: HermesPoolEntry): HermesPoolEntry {
  return { ...entry, modelCooldowns: Object.fromEntries(Object.entries(entry.modelCooldowns).map(([m, c]) => [m, { ...c }])) }
}

// ---------------------------------------------------------------------------
// Exhaustion TTL table (S2-K07/K08/K09, verified in entries.py)
// ---------------------------------------------------------------------------

export const EXHAUSTED_TTL_401_SECONDS = 300
export const EXHAUSTED_TTL_429_SECONDS = 3600
export const EXHAUSTED_TTL_DEFAULT_SECONDS = 3600
export const EXHAUSTED_TTL_SOLE_CREDENTIAL_SECONDS = 60
/** Transient benches by repeat strike: 30s -> 120s -> 300s (S2-K08). */
export const TRANSIENT_BENCH_SECONDS = [30, 120, 300] as const
export const TRANSIENT_STRIKE_QUIET_SECONDS = 900
/** Per-model benches never extend past a 7-day window + 1 day slack (S2-K09). */
export const MODEL_COOLDOWN_MAX_SECONDS = 8 * 24 * 3600

export function transientBenchSeconds(strikes: number): number {
  const index = Math.min(Math.max(strikes, 1), TRANSIENT_BENCH_SECONDS.length) - 1
  return TRANSIENT_BENCH_SECONDS[index] ?? 30
}

export interface ExhaustionInput {
  errorCode?: number
  failureReason?: string
  cooldownKind?: HermesCooldownKind
  transientStrikes?: number
  soleCredential?: boolean
  resetAtMs?: number
  nowMs: number
}

/** Credential-wide exhaustion TTL (S2-K07): 401 -> 300s; 429/other -> 3600s; sole-credential cap 60s for non-billing throttles; billing keeps the full bench; provider reset_at always wins. */
export function hermesExhaustedUntilMs(input: ExhaustionInput): number {
  if (input.resetAtMs !== undefined && Number.isFinite(input.resetAtMs)) return input.resetAtMs
  if (input.errorCode === 401) return input.nowMs + EXHAUSTED_TTL_401_SECONDS * 1000
  if (input.cooldownKind === "transient") {
    const brief = transientBenchSeconds(input.transientStrikes ?? 1) * 1000
    return input.nowMs + (input.soleCredential === true ? Math.min(brief, EXHAUSTED_TTL_SOLE_CREDENTIAL_SECONDS * 1000) : brief)
  }
  const base = (input.errorCode === 429 ? EXHAUSTED_TTL_429_SECONDS : EXHAUSTED_TTL_DEFAULT_SECONDS) * 1000
  const isBilling = input.errorCode === 402 || input.failureReason === "billing"
  if (input.failureReason === "billing_unverified" && input.errorCode !== 402) {
    return input.nowMs + Math.min(base, EXHAUSTED_TTL_SOLE_CREDENTIAL_SECONDS * 1000)
  }
  if (input.soleCredential === true && !isBilling) {
    return input.nowMs + Math.min(base, EXHAUSTED_TTL_SOLE_CREDENTIAL_SECONDS * 1000)
  }
  return input.nowMs + base
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

export interface HermesCredentialPoolDeps {
  dataDir?: string
  nowMs?: () => number
  rng?: () => number
  secretDeps?: HermesSecretStoreDeps
  /** Injected resolver override (tests); defaults to the W1 store resolver. */
  resolveSecret?: (ref: string) => Promise<{ ok: true; value: string } | HermesPoolRefusal>
  strategy?: HermesPoolStrategy
}

export interface HermesPoolAddInput {
  profileId: string
  accountRef: string
  label?: string
  priority?: number
  authType?: string
  source?: string
  singleUseRefresh?: boolean
  generation?: number
}

export interface HermesRefreshBoundInput {
  entryId: string
  /** Generation the caller believes is current; a mismatch means a peer already rotated. */
  expectedGeneration: number
  /** Injected token POST. Receives the current ref, returns the next ref + generation. Runs inside the locks. */
  post: (currentRef: string) => Promise<{ accountRef: string; generation?: number }>
}

export interface HermesCredentialPool {
  addEntry(input: HermesPoolAddInput): HermesPoolResult<HermesPoolEntry>
  listEntries(profileId?: string): HermesPoolEntry[]
  peek(profileId: string, opts?: { model?: string }): HermesPoolResult<HermesPoolEntry>
  choose(profileId: string, opts?: { model?: string }): HermesPoolResult<HermesPoolEntry>
  commit(entryId: string): HermesPoolResult<HermesPoolEntry>
  select(profileId: string, opts?: { model?: string }): HermesPoolResult<HermesPoolEntry>
  resolveForUse(entryId: string): Promise<{ ok: true; value: string } | HermesPoolRefusal>
  markExhausted(entryId: string, input: { errorCode?: number; failureReason?: string; cooldownKind?: HermesCooldownKind; resetAtMs?: number; model?: string; accountWide?: boolean }): HermesPoolResult<HermesPoolEntry>
  clearExhaustion(entryId: string, opts?: { model?: string }): HermesPoolResult<HermesPoolEntry>
  removeEntry(entryId: string): HermesPoolResult<{ removed: string }>
  refreshBound(input: HermesRefreshBoundInput): Promise<HermesPoolResult<HermesPoolEntry & { adoptedExisting?: boolean }>>
  adoptPeerRows(rows: readonly HermesPoolEntry[]): { adopted: string[]; ignored: string[] }
  isAvailable(entry: HermesPoolEntry, opts?: { model?: string }): boolean
}

export const HERMES_CREDENTIALS_FILE = "credentials.json" as const
export const HERMES_CREDENTIALS_LOCK = "credentials.lock" as const

export function hermesCredentialsPath(dataDir: string): string {
  return join(hermesRootDir(dataDir), HERMES_CREDENTIALS_FILE)
}

export function hermesCredentialsLockPath(dataDir: string): string {
  return join(hermesRootDir(dataDir), HERMES_CREDENTIALS_LOCK)
}

function entryIdFor(profileId: string, accountRef: string): string {
  return `${profileId}:${accountRef}`
}

export function createHermesCredentialPool(deps: HermesCredentialPoolDeps = {}): HermesCredentialPool {
  const now = deps.nowMs ?? Date.now
  const rng = deps.rng ?? Math.random
  let entries: HermesPoolEntry[] = []
  const removedRefs = new Set<string>()
  const roundRobinCursor = new Map<string, number>()
  let mutexTail: Promise<void> = Promise.resolve()

  const dataDir = deps.dataDir
  if (dataDir !== undefined && dataDir !== "") {
    const raw = readJsonSafe<unknown>(hermesCredentialsPath(dataDir))
    if (isRecord(raw) && Array.isArray(raw["entries"])) {
      for (const row of raw["entries"]) {
        if (!isRecord(row)) continue
        const clean = sanitizeHermesCredentialRow(row)
        const restored = reviveEntry(clean)
        if (restored !== undefined) entries.push(restored)
      }
      entries.sort((a, b) => a.priority - b.priority)
    }
    if (isRecord(raw) && Array.isArray(raw["removedRefs"])) {
      for (const ref of raw["removedRefs"]) if (typeof ref === "string") removedRefs.add(ref)
    }
  }

  function reviveEntry(row: Record<string, unknown>): HermesPoolEntry | undefined {
    const profileId = row["profileId"]
    const accountRef = row["accountRef"]
    if (typeof profileId !== "string" || profileId === "" || typeof accountRef !== "string" || accountRef === "") return undefined
    if (removedRefs.has(accountRef)) return undefined
    const modelCooldowns: Record<string, HermesPoolModelCooldown> = {}
    if (isRecord(row["modelCooldowns"])) {
      for (const [model, cd] of Object.entries(row["modelCooldowns"] as Record<string, unknown>)) {
        if (isRecord(cd) && typeof cd["untilMs"] === "number") {
          modelCooldowns[model] = {
            untilMs: cd["untilMs"],
            kind: (["window", "quota", "transient", "entitlement"] as string[]).includes(String(cd["kind"])) ? (cd["kind"] as HermesCooldownKind) : "quota",
            ...(typeof cd["errorCode"] === "number" ? { errorCode: cd["errorCode"] } : {}),
          }
        }
      }
    }
    return {
      id: typeof row["id"] === "string" ? row["id"] : entryIdFor(profileId, accountRef),
      profileId,
      accountRef,
      ...(typeof row["label"] === "string" ? { label: row["label"] } : {}),
      priority: typeof row["priority"] === "number" ? row["priority"] : 0,
      ...(typeof row["authType"] === "string" ? { authType: row["authType"] } : {}),
      source: typeof row["source"] === "string" ? row["source"] : "manual",
      ...(row["singleUseRefresh"] === true ? { singleUseRefresh: true } : {}),
      generation: typeof row["generation"] === "number" ? row["generation"] : 0,
      status: row["status"] === "exhausted" || row["status"] === "dead" ? row["status"] : "active",
      useCount: typeof row["useCount"] === "number" ? row["useCount"] : 0,
      ...(typeof row["lastUsedAtMs"] === "number" ? { lastUsedAtMs: row["lastUsedAtMs"] } : {}),
      ...(typeof row["lastStatusAtMs"] === "number" ? { lastStatusAtMs: row["lastStatusAtMs"] } : {}),
      ...(typeof row["lastErrorCode"] === "number" && Number.isFinite(row["lastErrorCode"]) ? { lastErrorCode: row["lastErrorCode"] } : {}),
      ...(typeof row["failureReason"] === "string" ? { failureReason: row["failureReason"] } : {}),
      ...(typeof row["cooldownKind"] === "string" ? { cooldownKind: row["cooldownKind"] as HermesCooldownKind } : {}),
      ...(typeof row["transientStrikes"] === "number" ? { transientStrikes: row["transientStrikes"] } : {}),
      ...(typeof row["transientAtMs"] === "number" ? { transientAtMs: row["transientAtMs"] } : {}),
      ...(typeof row["resetAtMs"] === "number" ? { resetAtMs: row["resetAtMs"] } : {}),
      modelCooldowns,
      ...(typeof row["secretFingerprint"] === "string" ? { secretFingerprint: row["secretFingerprint"] } : {}),
      ...(typeof row["updatedAtMs"] === "number" ? { updatedAtMs: row["updatedAtMs"] } : {}),
    }
  }

  function persist(): void {
    if (dataDir === undefined || dataDir === "") return
    const rows = entries.map((entry) => sanitizeHermesCredentialRow(cloneEntry(entry) as unknown as Record<string, unknown>))
    atomicWriteJson(hermesCredentialsPath(dataDir), { version: 1, entries: rows, removedRefs: [...removedRefs].sort() }, { mode: 0o600 })
  }

  function withMutex<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = mutexTail.then(fn, fn)
    mutexTail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function exhaustedUntil(entry: HermesPoolEntry): number | undefined {
    if (entry.status !== "exhausted") return undefined
    if (entry.resetAtMs !== undefined) return entry.resetAtMs
    if (entry.lastStatusAtMs === undefined) return undefined
    return hermesExhaustedUntilMs({
      nowMs: entry.lastStatusAtMs,
      ...(entry.lastErrorCode !== undefined ? { errorCode: entry.lastErrorCode } : {}),
      ...(entry.failureReason !== undefined ? { failureReason: entry.failureReason } : {}),
      ...(entry.cooldownKind !== undefined ? { cooldownKind: entry.cooldownKind } : {}),
      ...(entry.transientStrikes !== undefined ? { transientStrikes: entry.transientStrikes } : {}),
      soleCredential: entries.filter((e) => e.profileId === entry.profileId && e.status !== "dead").length <= 1,
    })
  }

  function isAvailable(entry: HermesPoolEntry, opts: { model?: string } = {}): boolean {
    if (entry.status === "dead") return false
    const at = now()
    if (entry.status === "exhausted") {
      const until = exhaustedUntil(entry)
      if (until === undefined || until > at) return false
      // TTL elapsed: the entry revives lazily on read (no background timers).
      entry.status = "active"
      entry.cooldownKind = undefined
      entry.failureReason = undefined
    }
    if (opts.model !== undefined) {
      const bench = entry.modelCooldowns[opts.model]
      if (bench !== undefined) {
        if (bench.untilMs > at) return false
        delete entry.modelCooldowns[opts.model]
      }
    }
    return true
  }

  function eligibleFor(profileId: string, model?: string): HermesPoolEntry[] {
    return entries
      .filter((entry) => entry.profileId === profileId)
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
      .filter((entry) => isAvailable(entry, model !== undefined ? { model } : {}))
  }

  function pickEligible(profileId: string, model?: string): HermesPoolEntry | undefined {
    const eligible = eligibleFor(profileId, model)
    if (eligible.length === 0) return undefined
    const strategy = deps.strategy ?? "fill_first"
    if (strategy === "least_used") {
      return [...eligible].sort((a, b) => a.useCount - b.useCount || a.priority - b.priority)[0]
    }
    if (strategy === "random") {
      const index = Math.min(Math.floor(rng() * eligible.length), eligible.length - 1)
      return eligible[Math.max(0, index)]
    }
    if (strategy === "round_robin") {
      const cursor = roundRobinCursor.get(profileId) ?? 0
      const picked = eligible[cursor % eligible.length]
      roundRobinCursor.set(profileId, cursor + 1)
      return picked
    }
    return eligible[0]
  }

  function findEntry(entryId: string): HermesPoolEntry | undefined {
    return entries.find((entry) => entry.id === entryId)
  }

  const pool: HermesCredentialPool = {
    addEntry(input) {
      if (typeof input.profileId !== "string" || input.profileId.trim() === "") {
        return refusal("invalid_entry", "pool entry refused: profile is required", "Name the provider profile the credential belongs to.")
      }
      if (typeof input.accountRef !== "string" || input.accountRef.trim() === "") {
        return refusal("invalid_entry", "pool entry refused: account ref is required", "Store the secret behind an env:/file:/keystore: ref and pool the ref.")
      }
      if (!isRefShaped(input.accountRef)) {
        return refusal("literal_secret_refused", "pool entry refused: account ref must be a secret ref, never a literal value", "Pass env:NAME, file:<path>, or keystore:<service>/<name>; the value stays in that store.")
      }
      const id = entryIdFor(input.profileId, input.accountRef)
      const existing = findEntry(id)
      if (existing !== undefined) return { ok: true, value: cloneEntry(existing) }
      const priority = input.priority ?? entries.filter((e) => e.profileId === input.profileId).reduce((max, e) => Math.max(max, e.priority), -1) + 1
      const entry: HermesPoolEntry = {
        id,
        profileId: input.profileId,
        accountRef: input.accountRef,
        ...(input.label !== undefined ? { label: input.label } : {}),
        priority,
        ...(input.authType !== undefined ? { authType: input.authType } : {}),
        source: input.source ?? "manual",
        ...(input.singleUseRefresh === true ? { singleUseRefresh: true } : {}),
        generation: input.generation ?? 0,
        status: "active",
        useCount: 0,
        modelCooldowns: {},
        secretFingerprint: hermesSecretFingerprint(input.accountRef),
        updatedAtMs: now(),
      }
      entries.push(entry)
      entries.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
      removedRefs.delete(input.accountRef)
      try {
        persist()
      } catch {
        // In-memory state stays authoritative for this process; disk failure surfaces on next persist.
      }
      return { ok: true, value: cloneEntry(entry) }
    },

    listEntries(profileId) {
      return entries
        .filter((entry) => profileId === undefined || entry.profileId === profileId)
        .map((entry) => cloneEntry(entry))
    },

    peek(profileId, opts) {
      const picked = pickEligible(profileId, opts?.model)
      if (picked === undefined) return refusal("no_available_entry", "no available credential for this profile", "Add a credential ref or wait out the active cooldown.")
      return { ok: true, value: cloneEntry(picked) }
    },

    choose(profileId, opts) {
      const picked = pickEligible(profileId, opts?.model)
      if (picked === undefined) return refusal("no_available_entry", "no available credential for this profile", "Add a credential ref or wait out the active cooldown.")
      return { ok: true, value: cloneEntry(picked) }
    },

    commit(entryId) {
      const entry = findEntry(entryId)
      if (entry === undefined) return refusal("unknown_entry", "credential entry not found", "List the pool entries for this profile first.")
      entry.useCount += 1
      entry.lastUsedAtMs = now()
      entry.updatedAtMs = now()
      return { ok: true, value: cloneEntry(entry) }
    },

    select(profileId, opts) {
      const picked = pickEligible(profileId, opts?.model)
      if (picked === undefined) return refusal("no_available_entry", "no available credential for this profile", "Add a credential ref or wait out the active cooldown.")
      picked.useCount += 1
      picked.lastUsedAtMs = now()
      picked.updatedAtMs = now()
      return { ok: true, value: cloneEntry(picked) }
    },

    async resolveForUse(entryId) {
      const entry = findEntry(entryId)
      if (entry === undefined) return refusal("unknown_entry", "credential entry not found", "List the pool entries for this profile first.")
      if (deps.resolveSecret !== undefined) {
        const resolved = await deps.resolveSecret(entry.accountRef)
        if (!resolved.ok) return resolved
        return { ok: true, value: resolved.value }
      }
      const resolved = await resolveHermesSecret(entry.accountRef, deps.secretDeps ?? {})
      if (!resolved.ok) {
        return refusal(
          resolved.code === "literal_secret_refused" ? "literal_secret_refused" : "unknown_entry",
          resolved.error,
          resolved.hint,
        )
      }
      return { ok: true, value: resolved.value }
    },

    markExhausted(entryId, input) {
      const entry = findEntry(entryId)
      if (entry === undefined) return refusal("unknown_entry", "credential entry not found", "List the pool entries for this profile first.")
      const at = now()
      const sole = entries.filter((e) => e.profileId === entry.profileId && e.status !== "dead").length <= 1
      if (input.model !== undefined && input.accountWide !== true) {
        // Per-model bench (S2-K09): siblings keep serving, this model rests on this credential.
        let until = hermesExhaustedUntilMs({
          nowMs: at,
          soleCredential: false,
          ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
          ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
          ...(input.resetAtMs !== undefined ? { resetAtMs: input.resetAtMs } : {}),
          ...(input.cooldownKind !== undefined ? { cooldownKind: input.cooldownKind } : {}),
        })
        const cap = at + MODEL_COOLDOWN_MAX_SECONDS * 1000
        if (until > cap) until = cap
        entry.modelCooldowns[input.model] = {
          untilMs: until,
          kind: input.cooldownKind ?? (input.errorCode === 400 ? "entitlement" : "quota"),
          ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
        }
        entry.updatedAtMs = at
        try {
          persist()
        } catch {
          // see addEntry
        }
        return { ok: true, value: cloneEntry(entry) }
      }
      const isTransient = input.cooldownKind === "transient"
      let strikes = entry.transientStrikes ?? 0
      if (isTransient) {
        const quiet = entry.transientAtMs === undefined || at - entry.transientAtMs > TRANSIENT_STRIKE_QUIET_SECONDS * 1000
        strikes = quiet ? 1 : strikes + 1
        entry.transientStrikes = strikes
        entry.transientAtMs = at
      }
      entry.status = "exhausted"
      entry.lastStatusAtMs = at
      entry.updatedAtMs = at
      if (input.errorCode !== undefined) entry.lastErrorCode = input.errorCode
      if (input.failureReason !== undefined) entry.failureReason = input.failureReason
      if (input.cooldownKind !== undefined) entry.cooldownKind = input.cooldownKind
      const until = hermesExhaustedUntilMs({
        nowMs: at,
        soleCredential: sole,
        ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
        ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
        ...(input.cooldownKind !== undefined ? { cooldownKind: input.cooldownKind } : {}),
        ...(isTransient ? { transientStrikes: strikes } : {}),
        ...(input.resetAtMs !== undefined ? { resetAtMs: input.resetAtMs } : {}),
      })
      entry.resetAtMs = until
      try {
        persist()
      } catch {
        // see addEntry
      }
      return { ok: true, value: cloneEntry(entry) }
    },

    clearExhaustion(entryId, opts) {
      const entry = findEntry(entryId)
      if (entry === undefined) return refusal("unknown_entry", "credential entry not found", "List the pool entries for this profile first.")
      if (opts?.model !== undefined) {
        delete entry.modelCooldowns[opts.model]
      } else {
        entry.status = "active"
        entry.resetAtMs = undefined
        entry.lastErrorCode = undefined
        entry.failureReason = undefined
        entry.cooldownKind = undefined
        entry.transientStrikes = undefined
        entry.transientAtMs = undefined
        entry.modelCooldowns = {}
      }
      entry.updatedAtMs = now()
      try {
        persist()
      } catch {
        // see addEntry
      }
      return { ok: true, value: cloneEntry(entry) }
    },

    removeEntry(entryId) {
      const entry = findEntry(entryId)
      if (entry === undefined) return refusal("unknown_entry", "credential entry not found", "List the pool entries for this profile first.")
      removedRefs.add(entry.accountRef)
      entries = entries.filter((candidate) => candidate.id !== entryId)
      try {
        persist()
      } catch {
        // see addEntry
      }
      return { ok: true, value: { removed: entryId } }
    },

    async refreshBound(input) {
      return withMutex(async () => {
        const entry = findEntry(input.entryId)
        if (entry === undefined) return refusal("unknown_entry", "credential entry not found", "List the pool entries for this profile first.")
        if (entry.status === "dead") return refusal("refresh_failed", "bound refresh refused: entry is dead", "Re-login the account instead of refreshing a dead row.")
        if (entry.generation !== input.expectedGeneration) {
          // A peer already rotated this grant: adopt it, never spend it twice (S2-A12/K06).
          return { ok: true, value: { ...cloneEntry(entry), adoptedExisting: true } }
        }
        let releaseLock: (() => void) | undefined
        if (dataDir !== undefined && dataDir !== "") {
          try {
            mkdirSync(hermesRootDir(dataDir), { recursive: true, mode: 0o700 })
            const lock = acquireLoopLock(hermesCredentialsLockPath(dataDir), { staleMs: 30_000, now })
            releaseLock = () => {
              lock.release()
            }
          } catch {
            return refusal("lock_busy", "bound refresh refused: credentials lock is held by another process", "Wait for the holder to finish, then retry; the single-use grant was not spent.")
          }
        }
        try {
          // Re-read generation inside the locks (peer may have rotated while we waited).
          const current = findEntry(input.entryId)
          if (current === undefined) return refusal("unknown_entry", "credential entry not found", "List the pool entries for this profile first.")
          if (current.generation !== input.expectedGeneration) {
            return { ok: true, value: { ...cloneEntry(current), adoptedExisting: true } }
          }
          let rotated: { accountRef: string; generation?: number }
          try {
            rotated = await input.post(current.accountRef)
          } catch {
            return refusal("refresh_failed", "bound refresh failed", "Retry the refresh; the previous ref remains in place.")
          }
          if (typeof rotated.accountRef !== "string" || !isRefShaped(rotated.accountRef)) {
            return refusal("literal_secret_refused", "bound refresh refused: rotated credential is not a secret ref", "The refresh transport must return a ref (env:/file:/keystore:), never a literal value.")
          }
          current.accountRef = rotated.accountRef
          // Entry id is stable across rotation (the pooled credential identity, not its current ref).
          current.generation = rotated.generation !== undefined ? Math.max(rotated.generation, input.expectedGeneration + 1) : input.expectedGeneration + 1
          current.secretFingerprint = hermesSecretFingerprint(rotated.accountRef)
          current.updatedAtMs = now()
          current.status = current.status === "dead" ? current.status : "active"
          current.resetAtMs = undefined
          try {
            persist()
          } catch {
            return refusal("refresh_failed", "bound refresh refused: rotated ref could not be persisted", "Free space in the data dir and retry; the grant was spent exactly once and must be re-read from the store.")
          }
          return { ok: true, value: cloneEntry(current) }
        } finally {
          releaseLock?.()
        }
      })
    },

    adoptPeerRows(rows) {
      const adopted: string[] = []
      const ignored: string[] = []
      for (const row of rows) {
        const existing = findEntry(row.id) ?? entries.find((e) => e.profileId === row.profileId && e.accountRef === row.accountRef)
        if (existing === undefined) {
          if (removedRefs.has(row.accountRef)) {
            ignored.push(row.id)
            continue
          }
          entries.push(cloneEntry(row))
          adopted.push(row.id)
          continue
        }
        // Fresher wins exactly once: higher generation, or same generation with a newer stamp.
        const fresher =
          row.generation > existing.generation ||
          (row.generation === existing.generation &&
            (row.updatedAtMs ?? 0) > (existing.updatedAtMs ?? 0) &&
            row.accountRef !== existing.accountRef)
        if (!fresher) {
          ignored.push(row.id)
          continue
        }
        const keepModelCooldowns = { ...existing.modelCooldowns }
        Object.assign(existing, cloneEntry(row), { modelCooldowns: { ...keepModelCooldowns, ...row.modelCooldowns } })
        adopted.push(row.id)
      }
      entries.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
      return { adopted, ignored }
    },

    isAvailable(entry, opts) {
      const live = findEntry(entry.id)
      return isAvailable(live ?? entry, opts ?? {})
    },
  }

  return pool
}

/** Env-name disposition helper (W1 hermes-env): secret-class names are ref material, never literal config. */
export function hermesPoolEnvDisposition(name: string): "secret-ref" | "other" {
  if (name.startsWith("HERMES_")) {
    return classifyHermesEnvName(name).class === "honored-secret-ref" ? "secret-ref" : "other"
  }
  return /(_API_KEY|_APIKEY|_TOKEN|_SECRET|_PASSWORD|_PRIVATE_KEY|_ACCESS_KEY)(_|$)/.test(name) ? "secret-ref" : "other"
}

// ---------------------------------------------------------------------------
// Codex quota probe (K02) + 401 wait-episode (K15)
// Source behavior: `hermes-agent` hermes_cli/auth_codex.py
// (_probe_codex_quota_restored, CODEX_QUOTA_PROBE_MIN_INTERVAL_SECONDS=300,
// _codex_usage_probe_url wham/api-codex split, per-token verdict cache keyed
// by sha256(token)[:16]), agent/credential_pool_selection.py
// (_codex_quota_probe_eligible: only 429/quota-shaped exhausted Codex rows),
// agent/credential_auth_recovery.py (TRANSIENT_AUTH_BACKOFF_S=(5,15,30),
// _MAX_AUTH_REFRESH_ATTEMPTS=2, _MAX_FAST_ADOPTIONS=2, _EPISODE_IDLE_S=120,
// one forced Nous refresh per episode). Numbers match the TTL table above.
// ---------------------------------------------------------------------------

export const CODEX_QUOTA_PROBE_MIN_INTERVAL_SECONDS = 300
export const TRANSIENT_AUTH_BACKOFF_SECONDS = [5, 15, 30] as const
export const AUTH_401_EPISODE_IDLE_SECONDS = 120
export const MAX_AUTH_REFRESH_ATTEMPTS = 2
export const MAX_FAST_ADOPTIONS = 2

export type HermesQuotaFetch = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<{ status: number; json?: () => Promise<unknown>; text?: () => Promise<string> }>

export interface HermesQuotaWindow {
  name: string
  usedPercent?: number
  resetsAtMs?: number
}

export type HermesQuotaProbeResult =
  | { ok: true; windows: HermesQuotaWindow[]; raw: unknown; restored: boolean | undefined }
  | {
      ok: false
      code:
        | "quota_probe_unauthorized"
        | "quota_probe_forbidden"
        | "quota_probe_not_found"
        | "quota_probe_malformed"
        | "quota_probe_network_error"
        | "missing_credential"
      error: string
      hint: string
    }

export interface HermesQuotaProbeCacheEntry {
  atMs: number
  outcome: "limited" | "restored" | "unknown" | "rejected" | "denied"
}

export type HermesQuotaProbeCache = Map<string, HermesQuotaProbeCacheEntry>

const defaultQuotaProbeCache: HermesQuotaProbeCache = new Map()

export function codexQuotaCacheKey(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16)
}

/** Usage endpoint split (Hermes _codex_usage_probe_url): /backend-api bases use /wham/usage, else /api/codex/usage. */
export function codexUsageProbeUrl(baseUrl: string | undefined): string {
  const normalized = (baseUrl ?? "").replace(/\/+$/, "").replace(/\/codex$/, "") || "https://chatgpt.com/backend-api"
  const prefix = normalized.includes("/backend-api") ? `${normalized}/wham` : `${normalized}/api/codex`
  return `${prefix}/usage`
}

const CODEX_WINDOW_LABELS_BY_SECONDS: Readonly<Record<number, string>> = { 18000: "Session", 604800: "Weekly" }
const CODEX_POSITIONAL_LABELS = ["Session", "Weekly"] as const

function codexWindowLabels(rateLimit: Record<string, unknown>): Array<[string, string]> {
  return CODEX_POSITIONAL_LABELS.map((fallback, index) => {
    const key = index === 0 ? "primary_window" : "secondary_window"
    const win = isRecord(rateLimit[key]) ? rateLimit[key] : {}
    const seconds = win["limit_window_seconds"]
    const label =
      typeof seconds === "number" && Number.isFinite(seconds)
        ? (CODEX_WINDOW_LABELS_BY_SECONDS[seconds] ?? fallback)
        : fallback
    return [key, label]
  })
}

function parseResetAtMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 10_000_000_000 ? value : value * 1000
  }
  if (typeof value === "string" && value.trim() !== "") {
    const asNum = Number(value)
    if (Number.isFinite(asNum) && asNum > 0) return asNum > 10_000_000_000 ? asNum : asNum * 1000
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * Live Codex quota probe (K02): GET the usage endpoint with the entry's
 * bearer (resolved by the caller into opts.token; the token is sent only
 * in the Authorization header and never appears in the result). Windows
 * are labeled by their published duration (18000s Session, 604800s
 * Weekly); a model-scoped additional_rate_limits window at 100% counts
 * against restored exactly like the account windows. The per-token
 * verdict is cached for CODEX_QUOTA_PROBE_MIN_INTERVAL_SECONDS so the
 * hot selection path cannot stampede the endpoint.
 */
export async function probeCodexQuota(
  transport: HermesQuotaFetch,
  entry: HermesPoolEntry,
  opts: {
    token?: string
    baseUrl?: string
    nowMs?: () => number
    minIntervalSeconds?: number
    cache?: HermesQuotaProbeCache
  } = {},
): Promise<HermesQuotaProbeResult> {
  const token = (opts.token ?? "").trim()
  if (token === "") {
    return {
      ok: false,
      code: "missing_credential",
      error: `codex quota probe refused: no bearer resolved for entry ${entry.id}`,
      hint: "Resolve the entry ref through the secret store (pool.resolveForUse) and pass the value in opts; it is sent only as a header.",
    }
  }
  const now = opts.nowMs ?? Date.now
  const cache = opts.cache ?? defaultQuotaProbeCache
  const minIntervalMs = (opts.minIntervalSeconds ?? CODEX_QUOTA_PROBE_MIN_INTERVAL_SECONDS) * 1000
  const cacheKey = codexQuotaCacheKey(token)
  const atMs = now()
  const cached = cache.get(cacheKey)
  if (cached !== undefined && atMs - cached.atMs < minIntervalMs) {
    if (cached.outcome === "rejected") {
      return { ok: false, code: "quota_probe_unauthorized", error: "codex quota probe refused: token rejected (401)", hint: "Rotate the grant once, then re-probe; concurrent callers share the throttle." }
    }
    if (cached.outcome === "denied") {
      return { ok: false, code: "quota_probe_unauthorized", error: "codex quota probe refused: token rejected and rotation denied in this throttle window (401)", hint: "Wait out the probe throttle window, then rotate and re-probe." }
    }
    // limited/restored/unknown verdicts are served from cache without a network call.
    return { ok: true, windows: [], raw: undefined, restored: cached.outcome === "restored" ? true : cached.outcome === "limited" ? false : undefined }
  }

  const refuse = (code: Extract<HermesQuotaProbeResult, { ok: false }>["code"], error: string, hint: string, outcome: HermesQuotaProbeCacheEntry["outcome"]): HermesQuotaProbeResult => {
    cache.set(cacheKey, { atMs, outcome })
    return { ok: false, code, error, hint }
  }

  let resp: { status: number; json?: () => Promise<unknown>; text?: () => Promise<string> }
  try {
    resp = await transport(codexUsageProbeUrl(opts.baseUrl), {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "codex-cli" },
    })
  } catch {
    return refuse("quota_probe_network_error", "codex quota probe failed: network error", "Check connectivity and retry after the probe throttle window.", "unknown")
  }
  if (resp.status === 401) {
    return refuse(
      "quota_probe_unauthorized",
      "codex quota probe refused: token rejected (401)",
      "Rotate the grant once (single-use), then re-probe; a peer-rotated replacement counts as the retry.",
      "rejected",
    )
  }
  if (resp.status === 403) {
    return refuse("quota_probe_forbidden", "codex quota probe refused: forbidden (403)", "The credential may not read usage for this account; re-login or pick another entry.", "unknown")
  }
  if (resp.status === 404) {
    return refuse("quota_probe_not_found", "codex quota probe refused: usage endpoint not found (404)", "Check the base URL (backend-api uses /wham/usage, others /api/codex/usage).", "unknown")
  }
  if (resp.status === 429) {
    cache.set(cacheKey, { atMs, outcome: "limited" })
    return { ok: true, windows: [], raw: undefined, restored: false }
  }
  if (resp.status !== 200) {
    return refuse("quota_probe_network_error", `codex quota probe failed: http_${resp.status}`, "Retry after the probe throttle window; the cooldown is kept meanwhile.", "unknown")
  }
  let payload: unknown
  try {
    payload = resp.json !== undefined ? await resp.json() : undefined
  } catch {
    return refuse("quota_probe_malformed", "codex quota probe refused: usage response is not JSON", "Retry after the probe throttle window; a malformed body proves nothing about the windows.", "unknown")
  }
  if (!isRecord(payload)) {
    return refuse("quota_probe_malformed", "codex quota probe refused: usage response is malformed", "Retry after the probe throttle window; a malformed body proves nothing about the windows.", "unknown")
  }
  const rateLimit = isRecord(payload["rate_limit"]) ? payload["rate_limit"] : {}
  const windows: HermesQuotaWindow[] = []
  let worstUsed: number | undefined
  const collect = (source: Record<string, unknown>, labels: Array<[string, string]>): void => {
    for (const [key, label] of labels) {
      const win = isRecord(source[key]) ? source[key] : {}
      const used = win["used_percent"]
      if (typeof used !== "number" || !Number.isFinite(used)) continue
      const reset = parseResetAtMs(win["reset_at"])
      windows.push({ name: label, usedPercent: used, ...(reset !== undefined ? { resetsAtMs: reset } : {}) })
      worstUsed = worstUsed === undefined ? used : Math.max(worstUsed, used)
    }
  }
  collect(rateLimit, codexWindowLabels(rateLimit))
  const additional = payload["additional_rate_limits"]
  if (Array.isArray(additional)) {
    for (const extra of additional) {
      if (!isRecord(extra)) continue
      const extraLimit = isRecord(extra["rate_limit"]) ? extra["rate_limit"] : {}
      collect(extraLimit, codexWindowLabels(extraLimit))
    }
  }
  const restored = worstUsed !== undefined ? worstUsed < 100 : undefined
  cache.set(cacheKey, { atMs, outcome: restored === true ? "restored" : restored === false ? "limited" : "unknown" })
  return { ok: true, windows, raw: payload, restored }
}

export interface Hermes401Episode {
  refreshes: number
  waits: number
  adoptions: number
  lastMs: number
  /** Fingerprints of keys already seen failing in this episode. Never values. */
  failedKeyFingerprints: string[]
}

export function freshHermes401Episode(nowMs: number): Hermes401Episode {
  return { refreshes: 0, waits: 0, adoptions: 0, lastMs: nowMs, failedKeyFingerprints: [] }
}

/** Episode rollover (K15): a 401 more than AUTH_401_EPISODE_IDLE_SECONDS after the last one starts a new episode. */
export function nextHermes401Episode(episode: Hermes401Episode | undefined, nowMs: number): Hermes401Episode {
  if (episode === undefined || nowMs - episode.lastMs > AUTH_401_EPISODE_IDLE_SECONDS * 1000) {
    return freshHermes401Episode(nowMs)
  }
  return { ...episode, failedKeyFingerprints: [...episode.failedKeyFingerprints], lastMs: nowMs }
}

export type Hermes401RecoveryAction =
  | { action: "refresh"; waitMs: 0; episode: Hermes401Episode }
  | { action: "retry-immediate"; waitMs: 0; episode: Hermes401Episode }
  | { action: "wait"; waitMs: number; episode: Hermes401Episode }
  | { action: "give-up"; waitMs: 0; episode: Hermes401Episode }

/**
 * 401 recovery plan (K15, credential_auth_recovery.py): Nous gets exactly
 * ONE forced refresh per episode; later 401s adopt a peer-rotated key
 * immediately (at most MAX_FAST_ADOPTIONS) or wait out the bounded
 * TRANSIENT_AUTH_BACKOFF ladder (5s, 15s, 30s), then give up. Other
 * providers may refresh up to MAX_AUTH_REFRESH_ATTEMPTS times before the
 * same wait ladder. Pure: peer key material arrives as fingerprints.
 */
export function planHermes401Recovery(input: {
  episode?: Hermes401Episode
  provider: string
  nowMs: number
  statusCode: number
  failedKeyFingerprint?: string
  peerRotatedKeyFingerprint?: string
}): Hermes401RecoveryAction {
  let episode = nextHermes401Episode(input.episode, input.nowMs)
  if (input.statusCode !== 401) return { action: "give-up", waitMs: 0, episode }
  if (
    input.failedKeyFingerprint !== undefined &&
    !episode.failedKeyFingerprints.includes(input.failedKeyFingerprint)
  ) {
    episode = { ...episode, failedKeyFingerprints: [...episode.failedKeyFingerprints, input.failedKeyFingerprint] }
  }
  const isNous = input.provider.toLowerCase() === "nous"
  const refreshCap = isNous ? 1 : MAX_AUTH_REFRESH_ATTEMPTS
  if (episode.refreshes < refreshCap) {
    episode = { ...episode, refreshes: episode.refreshes + 1 }
    return { action: "refresh", waitMs: 0, episode }
  }
  const peer = input.peerRotatedKeyFingerprint
  if (
    peer !== undefined &&
    peer !== "" &&
    !episode.failedKeyFingerprints.includes(peer) &&
    episode.adoptions < MAX_FAST_ADOPTIONS
  ) {
    episode = { ...episode, adoptions: episode.adoptions + 1 }
    return { action: "retry-immediate", waitMs: 0, episode }
  }
  const backoff = TRANSIENT_AUTH_BACKOFF_SECONDS[episode.waits]
  if (backoff !== undefined) {
    episode = { ...episode, waits: episode.waits + 1 }
    return { action: "wait", waitMs: backoff * 1000, episode }
  }
  return { action: "give-up", waitMs: 0, episode }
}

// ---------------------------------------------------------------------------
// Env seeding (K04)
// Source behavior: `hermes-agent` agent/credential_pool/seeding.py
// (_seed_from_env: each provider's declared key env vars plus numbered
// siblings VAR_2.. and already-persisted env:VAR names are upserted as
// env-sourced rows appended after the persisted rows; _Seeder.upsert
// refuses suppressed sources). This port follows the distilled contract:
// env rows are APPENDED after persisted rows with stable env_N numbering
// by sorted env-key order, and a profile that already has any persisted
// entry is suppressed (its persisted credential wins).
// ---------------------------------------------------------------------------

export interface HermesEnvSeedResult {
  entries: HermesPoolEntry[]
  seeded: HermesPoolEntry[]
}

/**
 * Seed credential-pool rows from env vars: for every profile with no
 * persisted entry, each present declared key env var (plus its numbered
 * siblings VAR_2, VAR_3, ...) becomes an `env:VAR` ref row appended after
 * the persisted rows, numbered env_1, env_2, ... by sorted env-key
 * order. Values are never read into the rows: only refs are stored.
 */
export function seedHermesPoolFromEnv(
  env: Record<string, string | undefined>,
  entries: readonly HermesPoolEntry[],
  opts: { nowMs?: number } = {},
): HermesEnvSeedResult {
  const now = opts.nowMs ?? Date.now()
  const out: HermesPoolEntry[] = entries.map((entry) => cloneEntry(entry))
  const seeded: HermesPoolEntry[] = []
  let nextPriority = out.reduce((max, entry) => Math.max(max, entry.priority), -1) + 1

  for (const profile of HERMES_PROVIDER_PROFILES) {
    if (out.some((entry) => entry.profileId === profile.id)) continue
    const present: string[] = []
    for (const base of profile.envKeyNames) {
      if ((env[base] ?? "").trim() !== "") present.push(base)
      let n = 2
      while ((env[`${base}_${n}`] ?? "").trim() !== "") {
        present.push(`${base}_${n}`)
        n += 1
      }
    }
    // Already-persisted env:VAR names for profiles with no rows cannot
    // occur here (suppression above), but keep sorted order stable.
    present.sort()
    present.forEach((envName, index) => {
      const accountRef = `env:${envName}`
      const entry: HermesPoolEntry = {
        id: `${profile.id}:env_${index + 1}`,
        profileId: profile.id,
        accountRef,
        label: envName,
        priority: nextPriority,
        authType: profile.authMode === "api-key" ? "api_key" : profile.authMode,
        source: accountRef,
        generation: 0,
        status: "active",
        useCount: 0,
        modelCooldowns: {},
        secretFingerprint: hermesSecretFingerprint(accountRef),
        updatedAtMs: now,
      }
      nextPriority += 1
      seeded.push(cloneEntry(entry))
      out.push(entry)
    })
  }
  return { entries: out, seeded }
}

export function hermesCredentialsFileExists(dataDir: string): boolean {
  return existsSync(hermesCredentialsPath(dataDir))
}

export interface HermesCredentialPoolFeatureDeps extends HermesCredentialPoolDeps {}

export function parseHermesCredentialPoolConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-credential-pool microlith (services-only, zero tools this
 * wave). Provides `hermes-credential-pool`: ref-only pool rows,
 * strategy selection, per-model and credential-wide benches, the
 * exactly-once bound refresh, and peer-rotation adoption. dataDir
 * comes from deps or ctx.paths.dataDir at init.
 */
export function createHermesCredentialPoolFeature(deps: HermesCredentialPoolFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-credential-pool",
    apiVersion: 1,
    provides: ["hermes-credential-pool"],
    configSchema: { parse: parseHermesCredentialPoolConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const pool = createHermesCredentialPool({
        ...deps,
        dataDir: deps.dataDir ?? ctx.paths?.dataDir,
      })
      const service = {
        pool,
        addEntry: (input: HermesPoolAddInput) => pool.addEntry(input),
        listEntries: (profileId?: string) => pool.listEntries(profileId),
        peek: (profileId: string, opts?: { model?: string }) => pool.peek(profileId, opts ?? {}),
        choose: (profileId: string, opts?: { model?: string }) => pool.choose(profileId, opts ?? {}),
        commit: (entryId: string) => pool.commit(entryId),
        select: (profileId: string, opts?: { model?: string }) => pool.select(profileId, opts ?? {}),
        resolveForUse: (entryId: string) => pool.resolveForUse(entryId),
        markExhausted: (entryId: string, input: Parameters<HermesCredentialPool["markExhausted"]>[1]) => pool.markExhausted(entryId, input),
        clearExhaustion: (entryId: string, opts?: { model?: string }) => pool.clearExhaustion(entryId, opts ?? {}),
        removeEntry: (entryId: string) => pool.removeEntry(entryId),
        refreshBound: (input: HermesRefreshBoundInput) => pool.refreshBound(input),
        adoptPeerRows: (rows: readonly HermesPoolEntry[]) => pool.adoptPeerRows(rows),
        strategies: [...HERMES_POOL_STRATEGIES],
        sanitizeRow: sanitizeHermesCredentialRow,
        probeCodexQuota,
        plan401Recovery: planHermes401Recovery,
        seedFromEnv: (env: Record<string, string | undefined>) => seedHermesPoolFromEnv(env, pool.listEntries()),
      }
      ctx.services.set("hermes-credential-pool", service)
      ctx.log("hermes-credential-pool ready", {})
      return {}
    },
  })
}
