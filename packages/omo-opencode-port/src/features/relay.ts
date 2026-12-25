// Relay (F16) microlith: dispatch signed envelopes to other devices.
//
// Flow for relay_dispatch (WRITE/EXEC tier, requires __userConfirmed=true):
//   1. sign the payload via the "device-relay" service
//      (DeviceRelayPort.signEnvelope(payload, deviceID), deep/28 section 3.6
//      envelope reuse: the signed record carries to/payload/sig).
//   2. enqueue the envelope into the companion daemon queue
//      (src/daemon/queue.ts: enqueueDelivery(agentDir, envelope) -> id).
//   3. when the target device has a baseUrl in config remotes, ALSO deliver
//      now via the "remote-sessions" port prompt
//      (RemoteSessionsPort.prompt(baseUrl, sessionID, text, headers?)).
// The dispatch result records which path happened: via "direct" when the
// remote prompt accepted the message, via "queued" when the envelope only
// (or still) sits in the daemon queue. Nothing here throws for a missing
// dependency: unavailable services answer as honest data with a reason.

import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { DeviceRecord } from "../daemon/registry.ts"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { DeviceRelayPort } from "./device-relay-protocol.ts"
import type { RemoteSessionsPort } from "./remote-sessions.ts"

export type { DeviceRelayPort, RemoteSessionsPort }

export const DEVICE_RELAY_SERVICE_KEY = "device-relay"
export const REMOTE_SESSIONS_SERVICE_KEY = "remote-sessions"
export const RELAY_LOCAL_DELIVERIES_KEY = "relay:deliveries"
export const RELAY_SECRET_REFUSAL = "secret refused in tool; use companion CLI with stdin/TTY" as const
export const RELAY_CONFIRMATION_REFUSAL =
  "relay_dispatch refused: user confirmation required for write/execute dispatch; resend with __userConfirmed=true" as const

export type RelayKind = "session.prompt" | "wake" | "task"
export type RelayVia = "direct" | "queued"
export type RelayResultStatus = "queued" | "acked" | "unknown"
export const RELAY_KINDS: readonly RelayKind[] = ["session.prompt", "wake", "task"]

export interface RelayRemoteEntry {
  baseUrl?: string
  url?: string
  headersEnv?: string
  deviceID?: string
  id?: string
}

export type RelayRemotesConfig =
  | Record<string, RelayRemoteEntry | string>
  | RelayRemoteEntry[]
  | undefined

export interface RelayConfig {
  remotes?: RelayRemotesConfig
  devices?: RelayRemotesConfig
}

export interface RelayQueueEntry extends Record<string, unknown> {
  deliveryID: string
  deviceID: string
  toDevice: string
  to: string
  kind: RelayKind
  payload: unknown
  payloadSha256: string
  signature?: string
  signedEnvelope: unknown
  envelope: unknown
  createdAt: string
  status: "queued"
  via: "queued"
  baseUrl?: string
}

/**
 * Queue functions injected for tests and wiring. Two call conventions are
 * accepted, detected by declared arity:
 *   - entry style (pinned for tests): enqueueDelivery(entry), listDeliveries()
 *   - daemon style (src/daemon/queue.ts): enqueueDelivery(agentDir, envelope),
 *     listDeliveries(agentDir, deviceID?)
 * With neither injected, both default to a guarded dynamic import of
 * ../daemon/queue.ts.
 */
export interface RelayFeatureDeps {
  enqueueDelivery?: ((entry: RelayQueueEntry) => unknown) | ((agentDir: string, envelope: Record<string, unknown>) => unknown)
  listDeliveries?: (() => unknown) | ((agentDir: string, deviceID?: string) => unknown)
  remotes?: RelayRemotesConfig
  devices?: RelayRemotesConfig
  registryPath?: string
}

interface NormalizedDelivery {
  id: string
  status?: RelayResultStatus
  via?: RelayVia
  deviceID?: string
  kind?: string
  envelope?: Record<string, unknown>
}

interface LocalDeliveryRecord {
  deliveryID: string
  deviceID: string
  kind: RelayKind
  via: RelayVia
  createdAt: string
}

interface NormalizedRemote {
  baseUrl?: string
  headersEnv?: string
}

const SECRET_MARKERS = ["token", "secret", "password", "phrase"] as const
const ACKED_STATUSES = new Set([
  "acked",
  "acknowledged",
  "delivered",
  "sent",
  "confirmed",
  "engine_applied",
  "applied",
  "completed",
  "complete",
  "done",
])
const QUEUED_STATUSES = new Set([
  "queued",
  "pending",
  "waiting",
  "transport_confirmed",
  "engine_dispatched",
  "in_flight",
  "in-flight",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

function trimmed(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function hasSecretKey(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (depth > 6 || value === null || typeof value !== "object") return false
  if (seen.has(value)) return false
  seen.add(value)
  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value as Record<string, unknown>)
  for (const [key, child] of entries) {
    const lowered = key.toLowerCase()
    if (SECRET_MARKERS.some((marker) => lowered.includes(marker))) return true
    if (hasSecretKey(child, depth + 1, seen)) return true
  }
  return false
}

function payloadSha256(payload: unknown): string {
  let text: string
  if (typeof payload === "string") {
    text = payload
  } else {
    try {
      text = JSON.stringify(payload) ?? "null"
    } catch {
      text = String(payload)
    }
  }
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function normalizeRemoteEntry(value: unknown): RelayRemoteEntry | undefined {
  if (typeof value === "string") {
    const baseUrl = trimmed(value)
    return baseUrl !== undefined ? { baseUrl } : {}
  }
  if (!isRecord(value)) return undefined
  const entry: RelayRemoteEntry = {}
  const baseUrl = trimmed(value["baseUrl"]) ?? trimmed(value["url"])
  if (baseUrl !== undefined) entry.baseUrl = baseUrl
  const headersEnv = trimmed(value["headersEnv"])
  if (headersEnv !== undefined) entry.headersEnv = headersEnv
  const deviceID = trimmed(value["deviceID"]) ?? trimmed(value["id"])
  if (deviceID !== undefined) entry.deviceID = deviceID
  return entry
}

function normalizeRemotes(raw: unknown): Map<string, RelayRemoteEntry> {
  const out = new Map<string, RelayRemoteEntry>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const entry = normalizeRemoteEntry(item)
      if (entry?.deviceID !== undefined) out.set(entry.deviceID, entry)
    }
    return out
  }
  if (!isRecord(raw)) return out
  for (const [name, value] of Object.entries(raw)) {
    const entry = normalizeRemoteEntry(value) ?? {}
    out.set(name, entry)
  }
  return out
}

export function parseRelayConfig(input: unknown): RelayConfig {
  if (!isRecord(input)) return {}
  const config: RelayConfig = {}
  const remotes = normalizeRemotes(input["remotes"])
  if (remotes.size > 0) config.remotes = Object.fromEntries(remotes)
  const devices = normalizeRemotes(input["devices"])
  if (devices.size > 0) config.devices = Object.fromEntries(devices)
  return config
}

type SignEnvelopeFn = (payload: unknown, recipientID: string) => Promise<unknown>

function signEnvelopeOf(candidate: unknown): SignEnvelopeFn | undefined {
  if (!candidate || (typeof candidate !== "object" && typeof candidate !== "function")) return undefined
  const holders: unknown[] = [candidate]
  if (isRecord(candidate)) {
    holders.push(candidate["signer"], candidate["relay"], candidate["port"], candidate["deviceRelay"])
  }
  for (const holder of holders) {
    if (!holder || (typeof holder !== "object" && typeof holder !== "function")) continue
    const fn = (holder as Record<string, unknown>)["signEnvelope"]
    if (typeof fn === "function") {
      return (payload: unknown, recipientID: string) =>
        (fn as (this: unknown, p: unknown, r: string) => Promise<unknown>).call(holder, payload, recipientID)
    }
  }
  return undefined
}

type RelayStatusFn = () => Promise<unknown>

function statusOf(candidate: unknown): RelayStatusFn | undefined {
  if (!candidate || typeof candidate !== "object") return undefined
  const fn = (candidate as Record<string, unknown>)["status"]
  if (typeof fn !== "function") return undefined
  return () => (fn as (this: unknown) => Promise<unknown>).call(candidate)
}

interface ResolvedPrompt {
  invoke: (...args: unknown[]) => Promise<unknown>
  /** Declared parameter count of the underlying port method (real RemoteSessionsPort.prompt declares 4). */
  arity: number
}

function promptOf(candidate: unknown): ResolvedPrompt | undefined {
  if (!candidate || (typeof candidate !== "object" && typeof candidate !== "function")) return undefined
  const holders: unknown[] = [candidate]
  if (isRecord(candidate)) {
    holders.push(candidate["sessions"], candidate["port"], candidate["client"], candidate["remoteSessions"])
  }
  for (const holder of holders) {
    if (!holder || (typeof holder !== "object" && typeof holder !== "function")) continue
    for (const name of ["prompt", "sendPrompt", "send"]) {
      const fn = (holder as Record<string, unknown>)[name]
      if (typeof fn === "function") {
        const callable = fn as (this: unknown, ...a: unknown[]) => Promise<unknown>
        return { invoke: (...args: unknown[]) => callable.call(holder, ...args), arity: fn.length }
      }
    }
  }
  return undefined
}

/** Headers for a remote entry, resolved from its headersEnv var at call time (remote-sessions semantics). */
function headersFor(entry: NormalizedRemote | undefined): Record<string, string> {
  const headersEnv = entry?.headersEnv
  if (headersEnv === undefined) return {}
  const raw = process.env[headersEnv]
  if (raw === undefined || raw.trim() === "") return {}
  const value = raw.trim()
  if (value.startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as unknown
      if (isRecord(parsed)) {
        const headers: Record<string, string> = {}
        for (const [key, val] of Object.entries(parsed)) {
          if (typeof val === "string") headers[key] = val
        }
        return headers
      }
    } catch {
      return {}
    }
    return {}
  }
  return { Authorization: `Bearer ${value}` }
}

function mapStatusValue(raw: unknown): RelayResultStatus | undefined {
  if (typeof raw !== "string") return undefined
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_")
  if (ACKED_STATUSES.has(key)) return "acked"
  if (QUEUED_STATUSES.has(key)) return "queued"
  return undefined
}

function deliveryIdOf(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw !== "") return raw
  if (!isRecord(raw)) return undefined
  return (
    str(raw["deliveryID"]) ??
    str(raw["deliveryId"]) ??
    str(raw["id"]) ??
    str(raw["command_id"]) ??
    str(raw["commandID"])
  )
}

function normalizeDelivery(raw: unknown): NormalizedDelivery | undefined {
  if (!isRecord(raw)) return undefined
  const envelope = isRecord(raw["envelope"]) ? raw["envelope"] : undefined
  const source: Record<string, unknown> = envelope ?? raw
  const id = deliveryIdOf(raw) ?? deliveryIdOf(source)
  if (id === undefined) return undefined
  const status =
    mapStatusValue(raw["status"]) ??
    mapStatusValue(raw["state"]) ??
    mapStatusValue(source["status"]) ??
    mapStatusValue(source["state"]) ??
    (raw["acked"] === true || source["acked"] === true || raw["acknowledged"] === true ? "acked" : undefined)
  const viaRaw = str(raw["via"]) ?? str(source["via"])
  const via: RelayVia | undefined = viaRaw === "direct" || viaRaw === "queued" ? viaRaw : undefined
  return {
    id,
    status,
    via,
    deviceID:
      str(raw["deviceID"]) ?? str(raw["toDevice"]) ?? str(source["deviceID"]) ?? str(source["toDevice"]) ?? str(source["to"]),
    kind: str(raw["kind"]) ?? str(source["kind"]),
    envelope,
  }
}

function normalizeDeliveries(raw: unknown): NormalizedDelivery[] {
  if (Array.isArray(raw)) {
    return raw.map(normalizeDelivery).filter((d): d is NormalizedDelivery => d !== undefined)
  }
  if (isRecord(raw)) {
    for (const key of ["deliveries", "entries", "items", "data"]) {
      const inner = raw[key]
      if (Array.isArray(inner)) return normalizeDeliveries(inner)
    }
  }
  return []
}

function normalizeDevices(raw: unknown): Array<{ deviceID: string; host?: string }> {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw["devices"])
      ? (raw["devices"] as unknown[])
      : isRecord(raw) && Array.isArray(raw["endpoints"])
        ? (raw["endpoints"] as unknown[])
        : isRecord(raw) && Array.isArray(raw["rows"])
          ? (raw["rows"] as unknown[])
          : []
  const out: Array<{ deviceID: string; host?: string }> = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!isRecord(item)) continue
    const deviceID = str(item["deviceID"]) ?? str(item["id"]) ?? str(item["device"])
    if (deviceID === undefined || seen.has(deviceID)) continue
    seen.add(deviceID)
    const host =
      str(item["baseUrl"]) ?? str(item["serveUrl"]) ?? str(item["url"]) ?? str(item["host"]) ?? str(item["endpoint"])
    out.push({ deviceID, ...(host !== undefined ? { host } : {}) })
  }
  return out
}

interface DaemonQueueModule {
  enqueueDelivery?: (agentDir: string, envelope: Record<string, unknown>) => unknown
  listDeliveries?: (agentDir: string, deviceID?: string) => unknown
  ackedQueueDir?: (agentDir: string) => string
}

interface DaemonRegistryModule {
  loadRegistry?: (agentDir: string) => DeviceRecord[]
}

const DAEMON_QUEUE_SPEC = "../daemon/queue.ts"
const DAEMON_REGISTRY_SPEC = "../daemon/registry.ts"

export function createRelayFeature(deps: RelayFeatureDeps = {}): MicroFeature<RelayConfig> {
  return defineFeature<RelayConfig>({
    name: "relay",
    apiVersion: 1,
    provides: ["relay"],
    claims: {
      tools: ["relay_status", "relay_dispatch", "relay_result"],
      commands: ["/relay"],
    },
    configSchema: { parse: parseRelayConfig },
    init(ctx: FeatureContext<RelayConfig>) {
      const agentDirOf = (): string => ctx.paths?.agentDir ?? ""

      const existingLocal = ctx.services?.get(RELAY_LOCAL_DELIVERIES_KEY)
      const local: Map<string, LocalDeliveryRecord> =
        existingLocal instanceof Map ? (existingLocal as Map<string, LocalDeliveryRecord>) : new Map()
      ctx.services?.set(RELAY_LOCAL_DELIVERIES_KEY, local)

      let queueModulePromise: Promise<DaemonQueueModule | undefined> | undefined
      const loadQueueModule = (): Promise<DaemonQueueModule | undefined> => {
        queueModulePromise ??= (async () => {
          try {
            const mod = (await import(DAEMON_QUEUE_SPEC)) as Record<string, unknown>
            const queue: DaemonQueueModule = {}
            if (typeof mod["enqueueDelivery"] === "function") {
              queue.enqueueDelivery = mod["enqueueDelivery"] as DaemonQueueModule["enqueueDelivery"]
            }
            if (typeof mod["listDeliveries"] === "function") {
              queue.listDeliveries = mod["listDeliveries"] as DaemonQueueModule["listDeliveries"]
            }
            if (typeof mod["ackedQueueDir"] === "function") {
              queue.ackedQueueDir = mod["ackedQueueDir"] as DaemonQueueModule["ackedQueueDir"]
            }
            return queue.enqueueDelivery !== undefined || queue.listDeliveries !== undefined ? queue : undefined
          } catch {
            queueModulePromise = undefined
            return undefined
          }
        })()
        return queueModulePromise
      }

      let registryModulePromise: Promise<DaemonRegistryModule | undefined> | undefined
      const loadRegistryModule = (): Promise<DaemonRegistryModule | undefined> => {
        registryModulePromise ??= (async () => {
          try {
            const mod = (await import(DAEMON_REGISTRY_SPEC)) as Record<string, unknown>
            if (typeof mod["loadRegistry"] !== "function") return undefined
            return { loadRegistry: mod["loadRegistry"] as DaemonRegistryModule["loadRegistry"] }
          } catch {
            registryModulePromise = undefined
            return undefined
          }
        })()
        return registryModulePromise
      }

      type EnqueueFn = (entry: RelayQueueEntry) => Promise<unknown>
      type ListFn = (deviceID?: string) => Promise<unknown>

      const resolveEnqueue = async (): Promise<{ fn?: EnqueueFn; source: "deps" | "daemon" | "none" }> => {
        const injected = deps.enqueueDelivery
        if (typeof injected === "function") {
          const fn = injected as (...args: unknown[]) => unknown
          if (fn.length >= 2) {
            return {
              source: "deps",
              fn: async (entry) => fn(agentDirOf(), entry as unknown as Record<string, unknown>),
            }
          }
          return { source: "deps", fn: async (entry) => fn(entry) }
        }
        const mod = await loadQueueModule()
        if (mod?.enqueueDelivery !== undefined) {
          const daemonEnqueue = mod.enqueueDelivery
          return {
            source: "daemon",
            fn: async (entry) => daemonEnqueue(agentDirOf(), entry as unknown as Record<string, unknown>),
          }
        }
        return { source: "none" }
      }

      const resolveList = async (): Promise<{ fn?: ListFn; source: "deps" | "daemon" | "none" }> => {
        const injected = deps.listDeliveries
        if (typeof injected === "function") {
          const fn = injected as (...args: unknown[]) => unknown
          if (fn.length >= 1) {
            return { source: "deps", fn: async (deviceID) => fn(agentDirOf(), deviceID) }
          }
          return { source: "deps", fn: async () => fn() }
        }
        const mod = await loadQueueModule()
        if (mod?.listDeliveries !== undefined) {
          const daemonList = mod.listDeliveries
          return { source: "daemon", fn: async (deviceID) => daemonList(agentDirOf(), deviceID) }
        }
        return { source: "none" }
      }

      const listDeliveriesSafe = async (): Promise<{ deliveries: NormalizedDelivery[]; available: boolean }> => {
        const resolved = await resolveList()
        if (resolved.fn === undefined) return { deliveries: [], available: false }
        try {
          const raw: unknown = await resolved.fn()
          return { deliveries: normalizeDeliveries(raw), available: true }
        } catch {
          return { deliveries: [], available: false }
        }
      }

      const isAckedOnDisk = async (deliveryID: string): Promise<boolean> => {
        const agentDir = agentDirOf()
        if (agentDir === "") return false
        const mod = await loadQueueModule()
        let ackedDir: string
        try {
          ackedDir =
            mod?.ackedQueueDir !== undefined
              ? mod.ackedQueueDir(agentDir)
              : join(agentDir, "relay-queue", "queue", "acked")
        } catch {
          return false
        }
        return existsSync(join(ackedDir, `${deliveryID}.json`))
      }

      const remotesOf = (): Map<string, RelayRemoteEntry> => {
        const merged = new Map<string, RelayRemoteEntry>()
        const apply = (raw: unknown): void => {
          for (const [key, entry] of normalizeRemotes(raw)) merged.set(key, entry)
        }
        apply((ctx.options as Record<string, unknown> | undefined)?.["remotes"])
        apply((ctx.options as Record<string, unknown> | undefined)?.["devices"])
        const config = ctx.config as RelayConfig | undefined
        apply(config?.remotes)
        apply(config?.devices)
        apply(deps.remotes)
        apply(deps.devices)
        return merged
      }

      const remoteFor = async (deviceID: string): Promise<NormalizedRemote | undefined> => {
        const remotes = remotesOf()
        const direct = remotes.get(deviceID)
        const byField = [...remotes.values()].find((entry) => entry.deviceID === deviceID)
        const entry = direct ?? byField
        const baseUrl = trimmed(entry?.baseUrl) ?? trimmed(entry?.url)
        if (baseUrl !== undefined) return { baseUrl, headersEnv: entry?.headersEnv }
        const devices = await registryDevices()
        const known = devices.find((d) => d.deviceID === deviceID)
        const host = known?.host
        if (host !== undefined && /^https?:\/\//.test(host)) return { baseUrl: host }
        return undefined
      }

      const registryDevices = async (): Promise<Array<{ deviceID: string; host?: string }>> => {
        const agentDir = agentDirOf()
        if (agentDir === "") return []
        const mod = await loadRegistryModule()
        if (mod?.loadRegistry !== undefined) {
          try {
            return normalizeDevices(mod.loadRegistry(agentDir))
          } catch {
            return []
          }
        }
        const path = deps.registryPath ?? join(agentDir, "devices.json")
        if (!existsSync(path)) return []
        try {
          return normalizeDevices(JSON.parse(readFileSync(path, "utf8")) as unknown)
        } catch {
          return []
        }
      }

      const localQueuedCount = (): number => {
        const seen = new Set<LocalDeliveryRecord>()
        let count = 0
        for (const record of local.values()) {
          if (seen.has(record)) continue
          seen.add(record)
          if (record.via === "queued") count += 1
        }
        return count
      }

      const relayStatus = async (): Promise<Record<string, unknown>> => {
        const notes: string[] = []
        const relayCandidate: unknown = ctx.services?.get(DEVICE_RELAY_SERVICE_KEY)
        const relayAvailable = relayCandidate !== undefined && relayCandidate !== null
        let daemonReachable = false
        const statusFn = statusOf(relayCandidate)
        if (statusFn !== undefined) {
          try {
            const raw: unknown = await statusFn()
            if (isRecord(raw)) {
              const daemonPath = str(raw["daemonPath"])
              daemonReachable = daemonPath !== undefined ? existsSync(daemonPath) : raw["mode"] === "local" && raw["reason"] === undefined
            }
          } catch {
            daemonReachable = false
          }
        }

        const devices = await registryDevices()
        const registryPresent = devices.length > 0 || existsSync(deps.registryPath ?? join(agentDirOf(), "devices.json"))
        if (!registryPresent) {
          notes.push(
            `no device registry found at ${deps.registryPath ?? join(agentDirOf(), "devices.json")}; reporting 0 known devices`,
          )
        }

        const { deliveries, available: queueAvailable } = await listDeliveriesSafe()
        let queued: number
        if (queueAvailable) {
          const queuedIds = new Set<string>()
          for (const d of deliveries) {
            const status = d.status ?? (d.via === "direct" ? "acked" : "queued")
            if (status === "queued") queuedIds.add(d.id)
          }
          const seenLocal = new Set<LocalDeliveryRecord>()
          for (const record of local.values()) {
            if (seenLocal.has(record)) continue
            seenLocal.add(record)
            if (record.via !== "queued") continue
            const inQueue = deliveries.some((d) => d.id === record.deliveryID)
            if (!inQueue) queuedIds.add(record.deliveryID)
          }
          queued = queuedIds.size
        } else {
          queued = localQueuedCount()
          notes.push("relay queue unavailable; queued count covers in-memory deliveries only")
        }
        if (!relayAvailable) {
          notes.push("device-relay service not registered; envelope signing unavailable")
        }

        return {
          deviceCount: devices.length,
          fleetCount: devices.length,
          devices: devices.map((d) => ({ deviceID: d.deviceID, ...(d.host !== undefined ? { host: d.host } : {}) })),
          queued,
          queuedCount: queued,
          daemonReachable,
          registryAvailable: registryPresent,
          queueAvailable,
          deviceRelayAvailable: relayAvailable,
          remoteSessionsAvailable: ctx.services?.get(REMOTE_SESSIONS_SERVICE_KEY) !== undefined,
          remotesConfigured: remotesOf().size,
          ...(notes.length > 0 ? { reason: notes.join("; ") } : {}),
        }
      }

      const relayDispatch = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        if (hasSecretKey(args)) return { error: RELAY_SECRET_REFUSAL }
        const deviceID = str(args["deviceID"]) ?? str(args["toDevice"]) ?? str(args["device"])
        const kindRaw = str(args["kind"]) ?? "session.prompt"
        if (deviceID === undefined) return { error: "deviceID is required" }
        if (!(RELAY_KINDS as readonly string[]).includes(kindRaw)) {
          return { error: `kind must be one of ${RELAY_KINDS.join(", ")}`, deviceID }
        }
        const kind = kindRaw as RelayKind
        if (args["__userConfirmed"] !== true) {
          return { error: RELAY_CONFIRMATION_REFUSAL, refused: true, deviceID, kind }
        }

        let payload: unknown
        if ("payload" in args) {
          payload = args["payload"]
        } else {
          const fallback: Record<string, unknown> = {}
          for (const key of ["sessionID", "text", "prompt", "message", "task", "taskID"]) {
            if (args[key] !== undefined) fallback[key] = args[key]
          }
          payload = Object.keys(fallback).length > 0 ? fallback : {}
        }

        const relayCandidate: unknown = ctx.services?.get(DEVICE_RELAY_SERVICE_KEY)
        const signEnvelope = signEnvelopeOf(relayCandidate)
        if (signEnvelope === undefined) {
          return {
            error: "device-relay service unavailable: signed envelope required before dispatch",
            reason: "no signEnvelope function on the device-relay service",
            deviceID,
            kind,
          }
        }
        let signed: unknown
        try {
          signed = await signEnvelope(payload, deviceID)
        } catch (error) {
          return { error: `signing failed: ${errMsg(error)}`, deviceID, kind }
        }

        const remote = await remoteFor(deviceID)
        const signedRecord = isRecord(signed) ? signed : undefined
        const signature =
          str(signedRecord?.["sig"]) ?? str(signedRecord?.["signature"]) ?? (typeof signed === "string" ? signed : undefined)
        const generatedID = randomUUID()
        const createdAt = new Date().toISOString()
        const entry: RelayQueueEntry = {
          ...(signedRecord !== undefined ? signedRecord : {}),
          version: 1,
          deliveryID: generatedID,
          id: signedRecord?.["id"] ?? generatedID,
          deviceID,
          toDevice: deviceID,
          to: deviceID,
          kind,
          payload: signedRecord !== undefined && "payload" in signedRecord ? signedRecord["payload"] : payload,
          payloadSha256: payloadSha256(payload),
          ...(signature !== undefined ? { signature } : {}),
          signedEnvelope: signed,
          envelope: signed,
          createdAt,
          status: "queued",
          via: "queued",
          ...(remote?.baseUrl !== undefined ? { baseUrl: remote.baseUrl } : {}),
        }

        const resolved = await resolveEnqueue()
        let deliveryID: string = generatedID
        let queueSourceNote: string | undefined
        if (resolved.fn !== undefined) {
          let enqueued: unknown
          try {
            enqueued = await resolved.fn(entry)
          } catch (error) {
            return { error: `enqueue failed: ${errMsg(error)}`, deviceID, kind, deliveryID }
          }
          const returnedID = deliveryIdOf(enqueued)
          if (returnedID !== undefined) deliveryID = returnedID
        } else {
          queueSourceNote = "daemon queue unavailable; delivery held in memory only"
        }

        const record: LocalDeliveryRecord = { deliveryID, deviceID, kind, via: "queued", createdAt }
        local.set(deliveryID, record)
        local.set(generatedID, record)

        let via: RelayVia = "queued"
        let delivered = false
        let directReason: string | undefined
        if (remote?.baseUrl !== undefined) {
          const sessionID =
            (isRecord(payload) ? str(payload["sessionID"]) ?? str(payload["sessionId"]) : undefined) ??
            str(args["sessionID"]) ??
            str(args["sessionId"])
          const text =
            (isRecord(payload)
              ? str(payload["text"]) ?? str(payload["prompt"]) ?? str(payload["message"]) ?? str(payload["body"])
              : typeof payload === "string"
                ? payload
                : undefined) ??
            str(args["text"]) ??
            str(args["prompt"])
          const resolvedPrompt = promptOf(ctx.services?.get(REMOTE_SESSIONS_SERVICE_KEY))
          if (resolvedPrompt === undefined) {
            directReason = "remote-sessions service unavailable; left queued"
          } else if (sessionID === undefined || text === undefined) {
            directReason = "direct delivery needs payload sessionID and text; left queued"
          } else {
            try {
              const headers = headersFor(remote)
              const request = {
                deviceID,
                baseUrl: remote.baseUrl,
                kind,
                payload,
                envelope: signed,
                signedEnvelope: signed,
                deliveryID,
                sessionID,
                text,
                headers,
              }
              if (resolvedPrompt.arity >= 2) {
                await resolvedPrompt.invoke(remote.baseUrl, sessionID, text, headers)
              } else {
                await resolvedPrompt.invoke(request)
              }
              via = "direct"
              delivered = true
              record.via = "direct"
            } catch (error) {
              directReason = `direct delivery failed: ${errMsg(error)}; left queued`
            }
          }
        }

        return {
          deliveryID,
          deviceID,
          kind,
          via,
          delivered,
          status: delivered ? "acked" : "queued",
          queued: !delivered,
          ...(directReason !== undefined ? { reason: directReason } : {}),
          ...(queueSourceNote !== undefined ? { queue: queueSourceNote } : {}),
        }
      }

      const relayResult = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        if (hasSecretKey(args)) return { error: RELAY_SECRET_REFUSAL, status: "unknown" }
        const requested =
          str(args["deliveryID"]) ?? str(args["deliveryId"]) ?? str(args["command_id"]) ?? str(args["id"])
        if (requested === undefined) return { error: "deliveryID is required", status: "unknown" }

        const { deliveries, available: queueAvailable } = await listDeliveriesSafe()
        const entry = deliveries.find(
          (d) => d.id === requested || str(d.envelope?.["deliveryID"]) === requested,
        )
        const localRecord = local.get(requested)

        if (entry !== undefined) {
          const status: RelayResultStatus =
            entry.status ?? (entry.via === "direct" || localRecord?.via === "direct" ? "acked" : "queued")
          if (entry.status !== "acked" && localRecord?.via === "direct") {
            return {
              deliveryID: requested,
              status: "acked",
              via: "direct",
              ...(localRecord.deviceID !== undefined ? { deviceID: localRecord.deviceID } : {}),
              ...(localRecord.kind !== undefined ? { kind: localRecord.kind } : {}),
            }
          }
          return {
            deliveryID: requested,
            status,
            ...(entry.via !== undefined ? { via: entry.via } : {}),
            ...(entry.deviceID !== undefined ? { deviceID: entry.deviceID } : {}),
            ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
          }
        }

        if (localRecord !== undefined) {
          return {
            deliveryID: requested,
            status: localRecord.via === "direct" ? "acked" : "queued",
            via: localRecord.via,
            deviceID: localRecord.deviceID,
            kind: localRecord.kind,
          }
        }

        if (await isAckedOnDisk(requested)) {
          return { deliveryID: requested, status: "acked", via: "queued" }
        }

        return {
          deliveryID: requested,
          status: "unknown",
          reason: queueAvailable
            ? "delivery not found in relay queue"
            : "relay queue unavailable and no local delivery record",
        }
      }

      const tools: Record<string, V1ToolDefinition> = {
        relay_status: {
          description:
            "Report relay fleet state: devices known from the daemon device registry (<agentDir>/devices.json), queued delivery count, and which relay services are registered. Missing daemon, registry, or services are reported as data (deviceCount 0 with a reason), never thrown. Read-only.",
          args: { type: "object", properties: {} },
          execute: async () => relayStatus(),
        },
        relay_dispatch: {
          description:
            "WRITE/EXEC: dispatch a signed envelope to another device. Requires __userConfirmed=true or the call is refused before any signing. Flow: sign via the device-relay service, enqueue in the daemon queue, and (when the device has a baseUrl in config remotes with payload sessionID and text) also deliver now via the remote-sessions prompt. Returns {deliveryID, via} where via is direct or queued.",
          args: {
            type: "object",
            properties: {
              deviceID: { type: "string" },
              kind: { type: "string", enum: ["session.prompt", "wake", "task"] },
              payload: { type: "object" },
              __userConfirmed: { type: "boolean" },
            },
            required: ["deviceID", "kind", "payload"],
          },
          execute: async (args) => relayDispatch(args ?? {}),
        },
        relay_result: {
          description:
            "Look up a delivery by deliveryID in the relay queue. Returns {status} as queued, acked, or unknown (honest when the queue is unavailable or the id is not found). Read-only.",
          args: {
            type: "object",
            properties: { deliveryID: { type: "string" } },
            required: ["deliveryID"],
          },
          execute: async (args) => relayResult(args ?? {}),
        },
      }

      return {
        tools,
        commands: {
          "/relay": {
            template:
              "Relay dispatch to other devices: call relay_status first for the known fleet and queued count. relay_dispatch is a write/execute operation and requires __userConfirmed=true; it signs an envelope, queues it in the daemon queue, and delivers directly over a configured remote baseUrl when one exists. Use relay_result with the returned deliveryID to check queued or acked state.",
          },
        },
      }
    },
  })
}
