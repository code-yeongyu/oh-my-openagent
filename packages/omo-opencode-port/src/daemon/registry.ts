import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export interface DeviceRecord {
  deviceID: string
  name?: string
  host?: string
  pubkey?: string
  enrolledAt: string
  lastSeenAt?: string
}

export function registryPath(agentDir: string): string {
  return join(agentDir, "devices.json")
}

const OPTIONAL_KEYS = ["name", "host", "pubkey", "lastSeenAt"] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseStoredRecord(raw: unknown): DeviceRecord {
  if (!isRecord(raw)) throw new Error("device registry unreadable")
  const deviceID = raw["deviceID"]
  const enrolledAt = raw["enrolledAt"]
  if (typeof deviceID !== "string" || deviceID === "" || typeof enrolledAt !== "string" || enrolledAt === "") {
    throw new Error("device registry unreadable")
  }
  const record: DeviceRecord = { deviceID, enrolledAt }
  for (const key of OPTIONAL_KEYS) {
    const value = raw[key]
    if (value !== undefined) {
      if (typeof value !== "string") throw new Error("device registry unreadable")
      record[key] = value
    }
  }
  return record
}

function normalizeRecord(rec: DeviceRecord): DeviceRecord {
  if (!isRecord(rec) || typeof rec.deviceID !== "string" || rec.deviceID === "") {
    throw new Error("deviceID required")
  }
  const record: DeviceRecord = {
    deviceID: rec.deviceID,
    enrolledAt: typeof rec.enrolledAt === "string" && rec.enrolledAt !== "" ? rec.enrolledAt : new Date().toISOString(),
  }
  for (const key of OPTIONAL_KEYS) {
    const value = rec[key]
    if (value !== undefined) {
      if (typeof value !== "string") throw new Error(`device ${key} must be a string`)
      record[key] = value
    }
  }
  return record
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmpPath = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    renameSync(tmpPath, path)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

/** Loads the device registry; a missing file is an empty registry, a corrupt file throws. */
export function loadRegistry(agentDir: string): DeviceRecord[] {
  const path = registryPath(agentDir)
  if (!existsSync(path)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
  } catch {
    throw new Error("device registry unreadable")
  }
  if (!Array.isArray(parsed)) throw new Error("device registry unreadable")
  return parsed.map(parseStoredRecord)
}

/** Saves the registry atomically (tmp + rename, mode 0600). */
export function saveRegistry(agentDir: string, devices: DeviceRecord[]): void {
  writeJsonAtomic(registryPath(agentDir), devices.map(normalizeRecord))
}

/**
 * Inserts or updates a device by exact deviceID. Undefined fields on `rec`
 * keep the stored value; `enrolledAt` defaults to now only for a new device
 * that carries none. Returns the full saved registry.
 */
export function upsertDevice(agentDir: string, rec: DeviceRecord): DeviceRecord[] {
  if (!isRecord(rec) || typeof rec.deviceID !== "string" || rec.deviceID === "") {
    throw new Error("deviceID required")
  }
  const devices = loadRegistry(agentDir)
  const index = devices.findIndex((device) => device.deviceID === rec.deviceID)
  const existing = index >= 0 ? devices[index] : undefined
  const defined: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rec)) {
    if (value !== undefined) defined[key] = value
  }
  const merged = normalizeRecord({ ...(existing ?? {}), ...defined } as DeviceRecord)
  if (existing) devices[index] = merged
  else devices.push(merged)
  saveRegistry(agentDir, devices)
  return devices
}

/**
 * Finds a device by exact ID (any length), else by unique prefix when the
 * query is at least 6 chars. A prefix matching several devices is ambiguous
 * and returns undefined rather than guessing.
 */
export function findDevice(agentDir: string, idOrPrefix: string): DeviceRecord | undefined {
  if (typeof idOrPrefix !== "string" || idOrPrefix === "") return undefined
  const devices = loadRegistry(agentDir)
  const exact = devices.find((device) => device.deviceID === idOrPrefix)
  if (exact) return exact
  if (idOrPrefix.length < 6) return undefined
  const matches = devices.filter((device) => device.deviceID.startsWith(idOrPrefix))
  return matches.length === 1 ? matches[0] : undefined
}
