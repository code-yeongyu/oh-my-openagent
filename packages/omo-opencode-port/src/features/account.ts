import { existsSync } from "node:fs"
import { join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { readSyncState } from "./sync-ceremonies.ts"
import {
  pullNoteSync,
  pushNoteSync,
  readE2eeStatus,
  type E2eePullResult,
  type E2eePushResult,
  type SyncE2eeStatus,
} from "./sync-e2ee.ts"

// account / multi-account / sync microliths.
// Security invariant: secrets are NEVER accepted via tool args. Any arg key
// containing token/secret/password/phrase is refused without echoing its value.
// No network handoff: this module never dials device-service (or any network
// peer). Sign-in and the sync ceremonies (enable/approve/recover) belong to
// the companion CLI over stdin/TTY. Sync status reads real local ceremony /
// E2EE state, and push/pull (local files only, no phrase needed) delegate to
// the real E2EE file-transport engine when sync is enabled.

export const SECRET_REFUSAL = "secret refused in tool; use companion CLI with stdin/TTY" as const
export const SYNC_NOTE = "sync ceremonies are companion-CLI TTY-only (omo-port sync enable|approve|recover|ownership); in-plugin phrase display refuses" as const
export const SYNC_NOT_ENABLED_ERROR = "sync not enabled; run omo-port sync enable in CLI" as const
export const SYNC_STATE_UNREADABLE_REASON = "sync state unreadable" as const
export const SYNC_ENGINE_UNAVAILABLE_REASON = "sync engine unavailable" as const
export const SYNC_PUSH_PATH_REQUIRED_ERROR = "sync push: refused; note path required" as const

const SECRET_MARKERS = ["token", "secret", "password", "phrase"] as const

export interface AccountStatus {
  signedIn: boolean
  provider?: string
  expiresAt?: string
  reason?: string
}

/** Structural twin of account-core's SecretApi (keystore.ts): the OS secret store the credential store reads through. */
export type AccountSecretApi = {
  readonly get: (key: { readonly service: string; readonly name: string }) => Promise<string | null>
  readonly set: (key: { readonly service: string; readonly name: string; readonly value: string }) => Promise<void>
  readonly delete: (key: { readonly service: string; readonly name: string }) => Promise<boolean>
}

export interface AccountCoreOptions {
  /** Explicit secret store; `null` means none is available. Absent defaults to Bun.secrets when present. */
  secrets?: AccountSecretApi | null
  /** Account service origin; absent defaults to OMO_SERVICE_API_URL, else the production API. */
  api?: string
  platform?: NodeJS.Platform
  home?: string
}

export const NO_SECRET_STORE_REASON = "no secret store available" as const
export const ACCOUNT_CORE_UNAVAILABLE_REASON = "account core unavailable" as const
export const CREDENTIAL_STORE_UNAVAILABLE_REASON = "credential store unavailable" as const
const DEFAULT_SERVICE_API = "https://api.omo.dev"

type AccountCoreModule = typeof import("@oh-my-opencode/account-core")
let accountCoreImport: Promise<AccountCoreModule> | undefined
function loadAccountCore(): Promise<AccountCoreModule> {
  accountCoreImport ??= import("@oh-my-opencode/account-core")
  return accountCoreImport
}

function defaultSecretApi(): AccountSecretApi | null {
  return typeof Bun !== "undefined" ? Bun.secrets : null
}

/**
 * Real account-core port: lazily loads @oh-my-opencode/account-core (cached once) and reads the
 * credential store. Only signedIn/provider/expiresAt ever leave this port; credential material
 * (access/refresh tokens, device keys) stays inside the store and is never copied into the status.
 * Failures answer as data with a fixed short reason, never the underlying error message.
 */
export class AccountCorePort implements AccountPort {
  constructor(private readonly options: AccountCoreOptions = {}) {}

  async status(): Promise<AccountStatus> {
    let mod: AccountCoreModule
    try {
      mod = await loadAccountCore()
    } catch {
      return { signedIn: false, reason: ACCOUNT_CORE_UNAVAILABLE_REASON }
    }
    try {
      const secrets = this.options.secrets !== undefined ? this.options.secrets : defaultSecretApi()
      if (secrets === null) return { signedIn: false, reason: NO_SECRET_STORE_REASON }
      const configured = this.options.api ?? process.env.OMO_SERVICE_API_URL ?? DEFAULT_SERVICE_API
      const api = typeof mod.serviceOrigin === "function" ? mod.serviceOrigin(configured) : configured
      const store = mod.createCredentialStore(api, {
        secrets,
        ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
        ...(this.options.home === undefined ? {} : { home: this.options.home }),
        ...(typeof mod.quietNotice === "function" ? { notice: mod.quietNotice } : {}),
      })
      const credentials: unknown = await store.read()
      if (credentials === null) return { signedIn: false }
      const record = credentials as Record<string, unknown>
      const out: AccountStatus = { signedIn: true }
      if (typeof record["provider"] === "string") out.provider = record["provider"]
      if (typeof record["accessTokenExpiresAt"] === "string") out.expiresAt = record["accessTokenExpiresAt"]
      return out
    } catch {
      return { signedIn: false, reason: CREDENTIAL_STORE_UNAVAILABLE_REASON }
    }
  }
}

export interface AccountPort {
  status(): Promise<AccountStatus>
  profiles?: ProfilesValue
  listProfiles?: ProfilesValue
}

export type ProfilesValue = readonly unknown[] | (() => Promise<readonly unknown[]> | readonly unknown[])

export interface AccountFeatureDeps {
  port?: AccountPort
  accountPort?: AccountPort
  profiles?: ProfilesValue
  listProfiles?: () => Promise<readonly unknown[]> | readonly unknown[]
  /** Forwarded to the default AccountCorePort when no port is injected. */
  secrets?: AccountSecretApi | null
  api?: string
  platform?: NodeJS.Platform
  home?: string
}

export type MultiAccountFeatureDeps = AccountFeatureDeps

/** Real local sync state as the sync tools report it: ceremony enablement plus the last E2EE transfer. */
export interface SyncEngineStatus {
  enabled: boolean
  phase?: string
  deviceID?: string
  reason?: string
  lastSync?: SyncE2eeStatus | null
}

export interface SyncStatusReport {
  enabled: boolean
  phase?: string
  deviceID?: string
  reason?: string
  lastSync?: SyncE2eeStatus
  note: string
}

/**
 * The real E2EE sync engine behind the sync tools (default: sync-e2ee.ts over
 * the local file transport). Tests inject a fake through `syncEngineFactory`.
 */
export interface SyncEnginePort {
  status(): Promise<SyncEngineStatus>
  push(request: { readonly path: string }): Promise<E2eePushResult>
  pull(): Promise<E2eePullResult>
}

export interface SyncEngineConfig {
  readonly agentDir: string
  readonly transportDir: string
  readonly repoDir: string
  readonly statePath: string
  readonly agentId: string
  readonly deviceID?: string
  readonly spaceId?: string
}

export type SyncEngineFactory = (config: SyncEngineConfig) => SyncEnginePort

export interface SyncFeatureDeps {
  port?: AccountPort
  accountPort?: AccountPort
  /** Injected sync engine (tests); used when no `syncEngineFactory` is given. */
  syncEngine?: SyncEnginePort
  /** Factory for the sync engine (tests); receives the resolved local config and wins over `syncEngine`. */
  syncEngineFactory?: SyncEngineFactory
  /** Explicit local dirs; absent defaults mirror the companion CLI (canonical agent dir, file transport under it). */
  agentDir?: string
  syncAgentDir?: string
  syncStateDir?: string
  syncStatePath?: string
  homeDir?: string
  transportDir?: string
  repoDir?: string
  deviceID?: string
  spaceId?: string
  agentId?: string
  /** Default note path for `sync_push` when the tool call carries no `path` arg. */
  syncNotePath?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPort(value: unknown): value is AccountPort {
  return isRecord(value) && typeof value["status"] === "function"
}

function hasSecretKey(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (depth > 5 || value === null || typeof value !== "object") return false
  if (seen.has(value)) return false
  seen.add(value)
  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value as Record<string, unknown>)
  for (const [key, child] of entries) {
    const lower = key.toLowerCase()
    if (SECRET_MARKERS.some((marker) => lower.includes(marker))) return true
    if (hasSecretKey(child, depth + 1, seen)) return true
  }
  return false
}

function resolvePort(deps: AccountFeatureDeps | AccountPort): AccountPort {
  if (isPort(deps)) return deps
  const record = deps as Record<string, unknown>
  const candidate = record["port"] ?? record["accountPort"]
  if (isPort(candidate)) return candidate
  // Default: the real account-core port.
  const core = deps as AccountFeatureDeps
  return new AccountCorePort({
    ...(core.secrets !== undefined ? { secrets: core.secrets } : {}),
    ...(typeof core.api === "string" ? { api: core.api } : {}),
    ...(typeof record["platform"] === "string" ? { platform: core.platform } : {}),
    ...(typeof core.home === "string" ? { home: core.home } : {}),
  })
}

async function profilesFromValue(value: unknown): Promise<unknown[] | undefined> {
  if (Array.isArray(value)) return [...value]
  if (typeof value === "function") {
    const out: unknown = await (value as () => unknown)()
    if (Array.isArray(out)) return [...out]
    return out === undefined ? [] : [out]
  }
  return undefined
}

async function resolveProfiles(deps: AccountFeatureDeps | AccountPort, port: AccountPort): Promise<unknown[]> {
  const record = deps as Record<string, unknown>
  const fromDeps = await profilesFromValue(record["profiles"] ?? record["listProfiles"])
  if (fromDeps !== undefined) return fromDeps
  if (typeof port.profiles === "function") return [...(await port.profiles())]
  if (typeof port.listProfiles === "function") return [...(await port.listProfiles())]
  const direct = await profilesFromValue((port as unknown as Record<string, unknown>)["profiles"])
  return direct ?? []
}

function toAccountStatus(value: AccountStatus): AccountStatus {
  const out: AccountStatus = { signedIn: value.signedIn === true }
  if (typeof value.provider === "string") out.provider = value.provider
  if (typeof value.expiresAt === "string") out.expiresAt = value.expiresAt
  if (typeof value.reason === "string" && value.reason !== "") out.reason = value.reason
  return out
}

function setService(ctx: FeatureContext | undefined, key: string, value: unknown): void {
  if (!ctx || typeof ctx !== "object") return
  const services = ctx.services
  if (services && typeof services.set === "function") services.set(key, value)
}

function tool(
  description: string,
  run: (args: Record<string, unknown>) => Promise<unknown>,
  args: Record<string, unknown> = {},
): V1ToolDefinition {
  return {
    description,
    args,
    async execute(args: Record<string, unknown>) {
      const received = args ?? {}
      if (hasSecretKey(received)) return { error: SECRET_REFUSAL }
      return run(received)
    },
  }
}

function syncRefusal(): { enabled: boolean; error: string; note: string } {
  return { enabled: false, error: SYNC_NOTE, note: SYNC_NOTE }
}

export function createAccountFeature(deps: AccountFeatureDeps | AccountPort = {}): MicroFeature {
  const port = resolvePort(deps)
  return defineFeature({
    name: "account",
    apiVersion: 1,
    claims: { tools: ["account_status"] },
    init(ctx?: FeatureContext) {
      setService(ctx, "account.port", port)
      return {
        tools: {
          account_status: tool("Report account sign-in status. Read-only; takes no arguments.", async () =>
            toAccountStatus(await port.status()),
          ),
        },
      }
    },
  })
}

export function createMultiAccountFeature(deps: AccountFeatureDeps | AccountPort = {}): MicroFeature {
  const port = resolvePort(deps)
  return defineFeature({
    name: "multi-account",
    apiVersion: 1,
    claims: { tools: ["account_profiles"] },
    init(ctx?: FeatureContext) {
      setService(ctx, "multi-account.port", port)
      return {
        tools: {
          account_profiles: tool(
            "List account profiles (read-only). Takes no arguments.",
            async () => ({ profiles: await resolveProfiles(deps, port) }),
          ),
        },
      }
    },
  })
}

const SYNC_SPACE_KEY_FILE = "sync-space.json"
const DEFAULT_SYNC_AGENT_ID = "default"

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => typeof value === "string" && value !== "")
}

// Explicit homeDir wins over env: strip HOME and the agent dir trio so
// the canonicalAgentDir home parameter decides.
function agentDirFromHome(homeDir: string | undefined): string {
  if (homeDir) {
    return canonicalAgentDir(
      {
        ...process.env,
        HOME: undefined,
        OMO_CODING_AGENT_DIR: undefined,
        SENPI_CODING_AGENT_DIR: undefined,
        PI_CODING_AGENT_DIR: undefined,
      },
      homeDir,
    )
  }
  return canonicalAgentDir()
}

function resolveSyncConfig(deps: SyncFeatureDeps): SyncEngineConfig {
  const agentId = firstNonEmpty(deps.agentId) ?? DEFAULT_SYNC_AGENT_ID
  const agentDir =
    firstNonEmpty(deps.agentDir, deps.syncAgentDir, deps.syncStateDir) ??
    agentDirFromHome(deps.homeDir)
  const statePath =
    firstNonEmpty(deps.syncStatePath) ??
    (deps.syncStateDir ? join(deps.syncStateDir, "sync-state.json") : join(agentDir, "sync-state.json"))
  const transportDir =
    firstNonEmpty(deps.transportDir) ?? process.env.OMO_SYNC_TRANSPORT_DIR ?? join(agentDir, "sync-transport")
  const repoDir = firstNonEmpty(deps.repoDir) ?? join(agentDir, "memory", "agents", agentId, "repo")
  return {
    agentDir,
    transportDir,
    repoDir,
    statePath,
    agentId,
    ...(deps.deviceID ? { deviceID: deps.deviceID } : {}),
    ...(deps.spaceId ? { spaceId: deps.spaceId } : {}),
  }
}

/**
 * Real enablement from local state: a readable ceremony state (`sync-state.json`)
 * enables sync; an unreadable one refuses; with no ceremony state, an existing
 * E2EE space key (`sync-space.json`, minted by a CLI push/pull) still counts.
 * Otherwise sync is honestly disabled. Last-sync comes from the E2EE status file.
 */
function readRealSyncStatus(config: SyncEngineConfig): SyncEngineStatus {
  const lastSync = readE2eeStatus(config.agentDir)
  const read = readSyncState(config.statePath)
  if (read.kind === "ok") {
    return { enabled: true, phase: read.state.phase, deviceID: read.state.deviceID, lastSync }
  }
  if (read.kind === "invalid") {
    return { enabled: false, reason: SYNC_STATE_UNREADABLE_REASON, lastSync }
  }
  if (existsSync(join(config.agentDir, SYNC_SPACE_KEY_FILE))) {
    return { enabled: true, lastSync }
  }
  return { enabled: false, reason: SYNC_NOT_ENABLED_ERROR, lastSync }
}

function createDefaultSyncEngine(config: SyncEngineConfig): SyncEnginePort {
  return {
    async status() {
      return readRealSyncStatus(config)
    },
    async push(request) {
      return pushNoteSync({
        agentDir: config.agentDir,
        transportDir: config.transportDir,
        repoDir: config.repoDir,
        path: request.path,
        ...(config.deviceID ? { deviceID: config.deviceID } : {}),
        ...(config.spaceId ? { spaceId: config.spaceId } : {}),
      })
    },
    async pull() {
      return pullNoteSync({
        agentDir: config.agentDir,
        transportDir: config.transportDir,
        repoDir: config.repoDir,
        ...(config.deviceID ? { deviceID: config.deviceID } : {}),
      })
    },
  }
}

function isSyncEngine(value: unknown): value is SyncEnginePort {
  return (
    isRecord(value) &&
    typeof value["status"] === "function" &&
    typeof value["push"] === "function" &&
    typeof value["pull"] === "function"
  )
}

function resolveSyncEngine(deps: SyncFeatureDeps): SyncEnginePort | null {
  try {
    const config = resolveSyncConfig(deps)
    if (typeof deps.syncEngineFactory === "function") return deps.syncEngineFactory(config)
    if (isSyncEngine(deps.syncEngine)) return deps.syncEngine
    return createDefaultSyncEngine(config)
  } catch {
    return null
  }
}

function toSyncStatus(status: SyncEngineStatus): SyncStatusReport {
  const out: SyncStatusReport = { enabled: status.enabled === true, note: SYNC_NOTE }
  if (typeof status.phase === "string" && status.phase !== "") out.phase = status.phase
  if (typeof status.deviceID === "string" && status.deviceID !== "") out.deviceID = status.deviceID
  const lastSync = status.lastSync
  if (
    lastSync &&
    typeof lastSync.lastSyncAt === "string" &&
    (lastSync.direction === "push" || lastSync.direction === "pull") &&
    typeof lastSync.path === "string" &&
    typeof lastSync.sha256 === "string"
  ) {
    out.lastSync = {
      lastSyncAt: lastSync.lastSyncAt,
      direction: lastSync.direction,
      path: lastSync.path,
      sha256: lastSync.sha256,
    }
  }
  if (out.enabled !== true && typeof status.reason === "string" && status.reason !== "") out.reason = status.reason
  return out
}

function syncGateError(status: SyncEngineStatus): string | null {
  if (status.enabled === true) return null
  return typeof status.reason === "string" && status.reason !== "" ? status.reason : SYNC_NOT_ENABLED_ERROR
}

function syncErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback
}

export function createSyncFeature(deps: SyncFeatureDeps = {}): MicroFeature {
  // Ceremonies (enable/approve/recover) stay companion-CLI TTY-only and phrase
  // display refuses here. Status reads real local state; push/pull operate on
  // local files only (no phrase needed), so they run in-plugin but only when
  // sync is enabled, delegating to the E2EE file-transport engine. No network.
  const engine = resolveSyncEngine(deps)
  const refuse = async (): Promise<unknown> => syncRefusal()

  async function engineStatus(): Promise<SyncEngineStatus | null> {
    if (!engine) return null
    try {
      return await engine.status()
    } catch {
      return null
    }
  }

  return defineFeature({
    name: "sync",
    apiVersion: 1,
    requires: ["memory"],
    claims: { tools: ["sync_status", "sync_push", "sync_pull", "sync_enable", "sync_approve", "sync_recover"] },
    init(ctx?: FeatureContext) {
      if (engine) setService(ctx, "sync.engine", engine)
      return {
        tools: {
          sync_status: tool(
            "Report sync status from local ceremony/E2EE state (read-only). Takes no arguments.",
            async () => {
              const status = await engineStatus()
              if (!engine || status === null) {
                return { enabled: false, reason: SYNC_ENGINE_UNAVAILABLE_REASON, note: SYNC_NOTE }
              }
              return toSyncStatus(status)
            },
          ),
          sync_push: tool(
            "Push one memory note over the local E2EE file transport when sync is enabled. Optional `path` arg; refuses when sync is not enabled and never accepts secret args.",
            async (args) => {
              const status = await engineStatus()
              if (!engine || status === null) return { error: SYNC_ENGINE_UNAVAILABLE_REASON }
              const gateError = syncGateError(status)
              if (gateError !== null) return { error: gateError }
              const pathArg = args["path"]
              const path = typeof pathArg === "string" && pathArg !== "" ? pathArg : deps.syncNotePath
              if (typeof path !== "string" || path === "") return { error: SYNC_PUSH_PATH_REQUIRED_ERROR }
              try {
                const result = await engine.push({ path })
                return {
                  pushed: true,
                  path: result.path,
                  sha256: result.sha256,
                  spaceId: result.spaceId,
                  blobRel: result.blobRel,
                  recipients: [...result.recipients],
                }
              } catch (error) {
                return { error: syncErrorMessage(error, "sync push failed") }
              }
            },
            { path: { type: "string" } },
          ),
          sync_pull: tool(
            "Pull the latest synced memory note over the local E2EE file transport when sync is enabled. Takes no arguments; refuses when sync is not enabled and never accepts secret args.",
            async () => {
              const status = await engineStatus()
              if (!engine || status === null) return { error: SYNC_ENGINE_UNAVAILABLE_REASON }
              const gateError = syncGateError(status)
              if (gateError !== null) return { error: gateError }
              try {
                const result = await engine.pull()
                return {
                  pulled: true,
                  path: result.path,
                  sha256: result.sha256,
                  spaceId: result.spaceId,
                  senderID: result.senderID,
                }
              } catch (error) {
                return { error: syncErrorMessage(error, "sync pull failed") }
              }
            },
          ),
          sync_enable: tool("Refuses: enabling sync is a companion-CLI TTY-only ceremony.", refuse),
          sync_approve: tool("Refuses: approving sync is a companion-CLI TTY-only ceremony.", refuse),
          sync_recover: tool("Refuses: recovery is a companion-CLI TTY-only ceremony.", refuse),
        },
      }
    },
  })
}
