import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { AccountPort } from "./account.ts"
import { readSyncState } from "./sync-ceremonies.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

// device-bootstrap microlith (N10).
// Security invariant: pairing/bootstrap is a TTY-only daemon ceremony.
// Pairing secrets never enter tools, so device_bootstrap always refuses.
// device_bootstrap_status is read-only: it asks the account port (provided
// via ctx.services at runtime) whether this device is signed in, and probes
// the local daemon endpoint files under the agent dir. Absence is proven by
// re-probing at 500 ms / 1 s / 2 s, matching the deep/26 bootstrap sequence:
// a live-but-slow daemon must never read as absent. Missing services answer
// as honest data (signedIn false plus a fixed unavailable reason), never by
// throwing into a tool call.

export const DEVICE_BOOTSTRAP_TTY_REFUSAL = "TTY required; run omo-port daemon pair in a terminal" as const
export const ACCOUNT_SERVICE_UNAVAILABLE_REASON = "account service unavailable" as const
export const DAEMON_REPROBE_DELAYS_MS = [500, 1000, 2000] as const

export type DaemonPresenceProof = "absent" | "present" | "unknown"

export interface DaemonPresence {
  daemonPresent: boolean
  proof: DaemonPresenceProof
}

export type ExistsFn = (path: string) => boolean | Promise<boolean>
export type SleepFn = (ms: number) => Promise<void> | void

export interface ProbeDaemonPresenceDeps {
  /** Presence check for one candidate path; defaults to fs existsSync. */
  existsFn?: ExistsFn
  /** Alias for existsFn. existsFn wins when both are given. */
  probeFn?: ExistsFn
  /** Delay between re-probes; defaults to a setTimeout promise. */
  sleepFn?: SleepFn
}

export interface DeviceBootstrapStatus {
  accountSignedIn: boolean
  daemonPresent: boolean
  deviceID?: string
  proof: DaemonPresenceProof
  reason?: string
}

export interface DeviceBootstrapFeatureDeps extends ProbeDaemonPresenceDeps {
  /** Explicit agent dir; absent defaults to ctx.paths.agentDir. */
  agentDir?: string
  /** Fallback account port; a port in ctx.services always wins when present. */
  accountPort?: AccountPort
}

export function daemonSocketPath(agentDir: string): string {
  return join(agentDir, "relay.sock")
}

export function daemonEndpointPath(agentDir: string): string {
  return join(agentDir, "endpoint.json")
}

const defaultSleep: SleepFn = (ms) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

/**
 * Probe for the local relay daemon under agentDir: relay.sock (POSIX socket)
 * or endpoint.json (Windows loopback shape). A clean present answers at once.
 * A clean absent is re-probed after 500 ms, 1 s, and 2 s; only absence on
 * every attempt proves "absent". A throwing probe answers "unknown".
 */
export async function probeDaemonPresence(
  agentDir: string,
  deps: ProbeDaemonPresenceDeps = {},
): Promise<DaemonPresence> {
  const exists = deps.existsFn ?? deps.probeFn ?? existsSync
  const sleep = deps.sleepFn ?? defaultSleep
  const present = async (): Promise<boolean> => {
    if (await exists(daemonSocketPath(agentDir))) return true
    return (await exists(daemonEndpointPath(agentDir))) === true
  }

  let found: boolean
  try {
    found = await present()
  } catch {
    return { daemonPresent: false, proof: "unknown" }
  }
  if (found) return { daemonPresent: true, proof: "present" }

  for (const delay of DAEMON_REPROBE_DELAYS_MS) {
    try {
      await sleep(delay)
      found = await present()
    } catch {
      return { daemonPresent: false, proof: "unknown" }
    }
    if (found) return { daemonPresent: true, proof: "present" }
  }
  return { daemonPresent: false, proof: "absent" }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function setService(ctx: FeatureContext | undefined, key: string, value: unknown): void {
  if (!ctx || typeof ctx !== "object") return
  const services = ctx.services
  if (services && typeof services.set === "function") services.set(key, value)
}

function serviceValue(ctx: FeatureContext | undefined, key: string): unknown {
  const services: unknown = ctx?.services
  if (!services || typeof services !== "object") return undefined
  if (typeof (services as Record<string, unknown>)["get"] === "function") {
    return (services as Map<string, unknown>).get(key)
  }
  if (isRecord(services)) return services[key]
  return undefined
}

interface ResolvedAccount {
  signedIn: boolean
  reason?: string
  deviceID?: string
}

function normalizeAccountStatus(value: unknown): ResolvedAccount | null {
  if (!isRecord(value) || typeof value["signedIn"] !== "boolean") return null
  const signedIn = value["signedIn"] === true
  const out: ResolvedAccount = { signedIn }
  if (!signedIn && typeof value["reason"] === "string" && value["reason"] !== "") out.reason = value["reason"]
  if (typeof value["deviceID"] === "string" && value["deviceID"] !== "") out.deviceID = value["deviceID"]
  return out
}

async function accountFromValue(value: unknown): Promise<ResolvedAccount | null> {
  if (isRecord(value) && typeof value["status"] === "function") {
    try {
      return normalizeAccountStatus(await (value["status"] as () => unknown)()) ??
        { signedIn: false, reason: ACCOUNT_SERVICE_UNAVAILABLE_REASON }
    } catch {
      return { signedIn: false, reason: ACCOUNT_SERVICE_UNAVAILABLE_REASON }
    }
  }
  return normalizeAccountStatus(value)
}

function deviceIDFromJsonFile(path: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (isRecord(parsed) && typeof parsed["deviceID"] === "string" && parsed["deviceID"] !== "") {
      return parsed["deviceID"]
    }
  } catch {
    return undefined
  }
  return undefined
}

function readBootstrapDeviceID(agentDir: string, dataDir: string | undefined): string | undefined {
  const candidates = [
    ...(dataDir ? [join(dataDir, "device-bootstrap", "bootstrap.json")] : []),
    join(agentDir, "device-bootstrap", "bootstrap.json"),
  ]
  for (const path of [...new Set(candidates)]) {
    const deviceID = deviceIDFromJsonFile(path)
    if (deviceID !== undefined) return deviceID
  }
  return undefined
}

function readSyncDeviceID(agentDir: string): string | undefined {
  const read = readSyncState(join(agentDir, "sync-state.json"))
  return read.kind === "ok" ? read.state.deviceID : undefined
}

export function createDeviceBootstrapFeature(deps: DeviceBootstrapFeatureDeps = {}): MicroFeature {
  return defineFeature({
    name: "device-bootstrap",
    apiVersion: 1,
    requires: ["device-relay-protocol", "account"],
    provides: ["device-bootstrap"],
    claims: { tools: ["device_bootstrap_status", "device_bootstrap"] },
    init(ctx?: FeatureContext) {
      const resolveAgentDir = (): string => deps.agentDir ?? ctx?.paths?.agentDir ?? canonicalAgentDir()

      async function resolveAccount(): Promise<ResolvedAccount> {
        const candidates: unknown[] = [
          serviceValue(ctx, "account.port"),
          serviceValue(ctx, "account"),
          deps.accountPort,
        ]
        for (const candidate of candidates) {
          if (candidate === undefined || candidate === null) continue
          const resolved = await accountFromValue(candidate)
          if (resolved !== null) return resolved
        }
        return { signedIn: false, reason: ACCOUNT_SERVICE_UNAVAILABLE_REASON }
      }

      async function status(): Promise<DeviceBootstrapStatus> {
        const agentDir = resolveAgentDir()
        const account = await resolveAccount()
        const presence = await probeDaemonPresence(agentDir, {
          ...(deps.existsFn ? { existsFn: deps.existsFn } : {}),
          ...(deps.probeFn ? { probeFn: deps.probeFn } : {}),
          ...(deps.sleepFn ? { sleepFn: deps.sleepFn } : {}),
        })
        const deviceID =
          readBootstrapDeviceID(agentDir, ctx?.paths?.dataDir) ??
          readSyncDeviceID(agentDir) ??
          account.deviceID
        return {
          accountSignedIn: account.signedIn,
          daemonPresent: presence.daemonPresent,
          ...(deviceID !== undefined ? { deviceID } : {}),
          proof: presence.proof,
          ...(account.reason !== undefined ? { reason: account.reason } : {}),
        }
      }

      setService(ctx, "device-bootstrap", { status })
      setService(ctx, "device-bootstrap.status", { status })

      return {
        tools: {
          device_bootstrap_status: {
            description:
              "Report device bootstrap status: account sign-in (via the account service), relay daemon presence by endpoint-file probe, deviceID when known, and the absence proof. Read-only; takes no arguments.",
            args: {},
            async execute() {
              return status()
            },
          },
          device_bootstrap: {
            description:
              "Refuses: device pairing/bootstrap is a TTY-only daemon ceremony (omo-port daemon pair); pairing secrets never enter tools.",
            args: {},
            async execute() {
              return { error: DEVICE_BOOTSTRAP_TTY_REFUSAL }
            },
          },
        },
      }
    },
  })
}
