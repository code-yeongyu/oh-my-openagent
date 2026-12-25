import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export interface Delivery {
  id: string
  envelope: Record<string, unknown>
}

export function relayQueueDir(agentDir: string): string {
  return join(agentDir, "relay-queue")
}

export function queueDir(agentDir: string): string {
  return join(relayQueueDir(agentDir), "queue")
}

export function ackedQueueDir(agentDir: string): string {
  return join(queueDir(agentDir), "acked")
}

export function deliveryPath(agentDir: string, id: string): string {
  return join(queueDir(agentDir), `${id}.json`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Device targets an envelope declares: `toDevice`/`to`/`deviceID`/`device`
 * string fields, plus any `wraps[].deviceID` recipients (sync-e2ee shape).
 * An envelope with no target is broadcast-shaped and matches no device filter.
 */
export function envelopeTargets(envelope: Record<string, unknown>): string[] {
  const targets: string[] = []
  for (const key of ["toDevice", "to", "deviceID", "device"]) {
    const value = envelope[key]
    if (typeof value === "string" && value !== "" && !targets.includes(value)) targets.push(value)
  }
  const wraps = envelope["wraps"]
  if (Array.isArray(wraps)) {
    for (const wrap of wraps) {
      if (isRecord(wrap)) {
        const deviceID = wrap["deviceID"]
        if (typeof deviceID === "string" && deviceID !== "" && !targets.includes(deviceID)) targets.push(deviceID)
      }
    }
  }
  return targets
}

function writeJsonAtomic0600(path: string, value: unknown): void {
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

/** Stores an envelope as relay-queue/queue/<uuid>.json (mode 0600); returns the delivery id. */
export function enqueueDelivery(agentDir: string, envelope: Record<string, unknown>): string {
  if (!isRecord(envelope)) throw new Error("envelope must be an object")
  const id = randomUUID()
  writeJsonAtomic0600(deliveryPath(agentDir, id), envelope)
  return id
}

/**
 * Lists pending deliveries oldest first. Files that do not parse as a JSON
 * object are skipped (left on disk, never silently deleted). When `deviceID`
 * is given, only envelopes targeting that device are returned.
 */
export function listDeliveries(agentDir: string, deviceID?: string): Delivery[] {
  const dir = queueDir(agentDir)
  if (!existsSync(dir)) return []
  const entries = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      let mtimeMs = 0
      try {
        mtimeMs = statSync(join(dir, name)).mtimeMs
      } catch {
        mtimeMs = 0
      }
      return { name, mtimeMs }
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
  const deliveries: Delivery[] = []
  for (const { name } of entries) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    if (deviceID !== undefined && !envelopeTargets(parsed).includes(deviceID)) continue
    deliveries.push({ id: name.slice(0, -".json".length), envelope: parsed })
  }
  return deliveries
}

function safeDeliveryId(id: unknown): string | undefined {
  if (typeof id !== "string" || id === "") return undefined
  const bare = id.endsWith(".json") ? id.slice(0, -".json".length) : id
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(bare)) return undefined
  return bare
}

/**
 * Acks a delivery by moving its file to queue/acked/ (never deleting it).
 * Returns false for an unknown or malformed id; an acked id cannot ack again.
 */
export function ackDelivery(agentDir: string, id: string): boolean {
  const safe = safeDeliveryId(id)
  if (safe === undefined) return false
  const source = deliveryPath(agentDir, safe)
  if (!existsSync(source)) return false
  mkdirSync(ackedQueueDir(agentDir), { recursive: true })
  renameSync(source, join(ackedQueueDir(agentDir), `${safe}.json`))
  return true
}

export function pendingCount(agentDir: string, deviceID?: string): number {
  return listDeliveries(agentDir, deviceID).length
}
