import { spawnSync } from "node:child_process"
import { X_OK } from "node:constants"
import { accessSync, existsSync, readFileSync, statSync } from "node:fs"
import { delimiter, join } from "node:path"
import { loadRegistry, registryPath, type DeviceRecord } from "../daemon/registry.ts"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"

// mesh-pairing microlith (DORI-COMPAT-PLAN sections 2.2, 2.4, 3.6, 5 K3).
// License posture (DORI-LICENSE-GATE.md): doriterm is AGPL-3.0-only, so no
// doriterm code, constants, or state layout are copied here. The stock
// external doriface-host binary is only presence/version probed; pairing and
// revoking are TTY CLI ceremonies (omo-port mesh pair / omo-port mesh
// revoke, owned by the integrator in src/cli/main.ts) and always refuse
// in-plugin. Secret material never appears in tool results or logs: tool
// args are ignored by the refusals, registry pubkeys are never echoed, and
// roster records are allowlist-normalized before display.
//
// State rule: plugin tools are read-only. The mesh roster lives at
// <agentDir>/mesh/records.jsonl and is written only by the TTY ceremonies,
// never by these tools. requires (sync, device-bootstrap) are soft services:
// they are probed in ctx.services at call time and reported as data, never
// as init failures.

export const MESH_PAIRING_TOOLS = ["mesh_status", "mesh_pair", "mesh_revoke"] as const
export const MESH_HOST_BINARY = "doriface-host" as const
// Measured on the stock doriface-host 0.1.54 binary: `--version` prints
// "doriface-host 0.1.54" on stdout and exits 0 (there is no `version`
// subcommand in the 0.1.54 help grammar).
export const MESH_HOST_VERSION_ARGS = ["--version"] as const

export const MESH_PAIR_REFUSAL =
  "mesh pairing refused in-plugin: pairing is a TTY-only ceremony; run omo-port mesh pair in a terminal (it drives the external doriface-host binary; no pairing secret is accepted by tools)" as const
export const MESH_REVOKE_REFUSAL =
  "mesh revocation refused in-plugin: revoking is a TTY-only ceremony; run omo-port mesh revoke in a terminal (it drives the external doriface-host binary; no revocation secret is accepted by tools)" as const
export const MESH_PAIR_GUIDANCE = MESH_PAIR_REFUSAL
export const MESH_REVOKE_GUIDANCE = MESH_REVOKE_REFUSAL

export interface MeshRefusalResult {
  ok: false
  refused: true
  error: string
  guidance: string
}

export interface MeshRosterRecord {
  deviceID?: string
  name?: string
  host?: string
  /** Grouped display form only (see formatFingerprint); never the raw contiguous form. */
  fingerprint?: string
  fingerprintDisplay?: string
  status?: string
  pairedAt?: string
  enrolledAt?: string
  lastSeenAt?: string
  revokedAt?: string
}

export interface MeshHostPresence {
  binary: typeof MESH_HOST_BINARY
  present: boolean
  path?: string
  version?: string
}

export type MeshHostProbeResult =
  | boolean
  | string
  | { present?: boolean; found?: boolean; path?: string; version?: string | null }
  | null
  | undefined

/** Presence/version probe for the external doriface-host binary. */
export type MeshHostProbe = () => MeshHostProbeResult | Promise<MeshHostProbeResult>

export interface MeshDeviceSummary {
  deviceID: string
  name?: string
  host?: string
  enrolledAt: string
  lastSeenAt?: string
}

export interface MeshStatus {
  ok: true
  agentDir: string
  degraded: boolean
  degradedReasons: string[]
  lines: string[]
  host: MeshHostPresence
  hostPresent: boolean
  devices: MeshDeviceSummary[]
  deviceCount: number
  registryPresent: boolean
  registryError?: string
  roster: MeshRosterRecord[]
  rosterCount: number
  rosterPath: string
  rosterPresent: boolean
  syncPresent: boolean
  deviceBootstrapPresent: boolean
}

export type MeshRegistryLoader = (
  agentDir: string,
) => readonly DeviceRecord[] | Promise<readonly DeviceRecord[]>

export interface MeshPairingDeps {
  /** Explicit agent dir; absent defaults to ctx.paths.agentDir. */
  agentDir?: string
  /** Injected doriface-host presence/version probe (tests stay hermetic). */
  hostProbe?: MeshHostProbe
  /** Alias for hostProbe. */
  probeHost?: MeshHostProbe
  /** Alias for hostProbe. */
  dorifaceHostProbe?: MeshHostProbe
  /** Alias for hostProbe. */
  probeDorifaceHost?: MeshHostProbe
  /** Alias for hostProbe. */
  hostPresenceProbe?: MeshHostProbe
  /** Injected daemon registry loader; defaults to daemon/registry.ts loadRegistry. */
  loadRegistry?: MeshRegistryLoader
  /** Alias for loadRegistry. */
  registryLoader?: MeshRegistryLoader
}

export type MeshPairingFeatureDeps = MeshPairingDeps

export function meshRosterPath(agentDir: string): string {
  return join(agentDir, "mesh", "records.jsonl")
}

export function meshRecordsPath(agentDir: string): string {
  return meshRosterPath(agentDir)
}

/**
 * Groups-only fingerprint display: strips every non-alphanumeric separator
 * and regroups the remainder into blocks of four separated by single
 * spaces, for example "abcd1234ef" becomes "abcd 1234 ef". Pure and
 * idempotent; empty or non-string input gives "".
 */
export function formatFingerprint(fp: string): string {
  if (typeof fp !== "string") return ""
  const compact = fp.replace(/[^A-Za-z0-9]/g, "")
  const groups: string[] = []
  for (let i = 0; i < compact.length; i += 4) groups.push(compact.slice(i, i + 4))
  return groups.join(" ")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function strField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function normalizeRosterRecord(raw: unknown): MeshRosterRecord | undefined {
  if (!isRecord(raw)) return undefined
  const record: MeshRosterRecord = {}
  const deviceID = strField(raw["deviceID"]) ?? strField(raw["deviceId"]) ?? strField(raw["id"])
  if (deviceID !== undefined) record.deviceID = deviceID
  const name = strField(raw["name"])
  if (name !== undefined) record.name = name
  const host = strField(raw["host"]) ?? strField(raw["hostname"])
  if (host !== undefined) record.host = host
  const fingerprintRaw = strField(raw["fingerprint"]) ?? strField(raw["fp"]) ?? strField(raw["fingerprintDisplay"])
  if (fingerprintRaw !== undefined) {
    const grouped = formatFingerprint(fingerprintRaw)
    if (grouped !== "") {
      record.fingerprint = grouped
      record.fingerprintDisplay = grouped
    }
  }
  const status = strField(raw["status"]) ?? strField(raw["state"])
  if (status !== undefined) record.status = status
  const pairedAt = strField(raw["pairedAt"])
  if (pairedAt !== undefined) record.pairedAt = pairedAt
  const enrolledAt = strField(raw["enrolledAt"])
  if (enrolledAt !== undefined) record.enrolledAt = enrolledAt
  const lastSeenAt = strField(raw["lastSeenAt"])
  if (lastSeenAt !== undefined) record.lastSeenAt = lastSeenAt
  const revokedAt = strField(raw["revokedAt"])
  if (revokedAt !== undefined) record.revokedAt = revokedAt
  return Object.keys(record).length > 0 ? record : undefined
}

interface RosterParse {
  records: MeshRosterRecord[]
  skipped: number
}

function parseRosterWithStats(text: unknown): RosterParse {
  if (typeof text !== "string" || text === "") return { records: [], skipped: 0 }
  const records: MeshRosterRecord[] = []
  let skipped = 0
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line) as unknown
    } catch {
      skipped += 1
      continue
    }
    const record = normalizeRosterRecord(parsed)
    if (record === undefined) {
      skipped += 1
      continue
    }
    records.push(record)
  }
  return { records, skipped }
}

/**
 * Parses mesh roster JSONL tolerantly: blank lines are ignored, corrupt or
 * non-object lines are skipped, and each surviving record is normalized to
 * the public allowlist with its fingerprint in grouped display form.
 * Round-trips its own output (grouping is idempotent).
 */
export function parseRosterJsonl(text: string): MeshRosterRecord[] {
  return parseRosterWithStats(text).records
}

function sanitizeVersionText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const firstLine = raw.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "")
  if (firstLine === undefined) return undefined
  const text = firstLine.replace(/\s+/g, " ").slice(0, 80)
  return text === "" ? undefined : text
}

function whichDorifaceHost(env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const pathValue = typeof env["PATH"] === "string" ? env["PATH"] : ""
    if (pathValue === "") return undefined
    const candidates = process.platform === "win32" ? [MESH_HOST_BINARY, `${MESH_HOST_BINARY}.exe`] : [MESH_HOST_BINARY]
    for (const dir of pathValue.split(delimiter)) {
      if (dir === "") continue
      for (const candidate of candidates) {
        const full = join(dir, candidate)
        try {
          if (!statSync(full).isFile()) continue
          if (process.platform !== "win32") accessSync(full, X_OK)
          return full
        } catch {
          continue
        }
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

/** Default probe: PATH scan for doriface-host, then an argv-only --version call (1s timeout). */
export function defaultMeshHostProbe(): MeshHostPresence {
  const path = whichDorifaceHost()
  if (path === undefined) return { binary: MESH_HOST_BINARY, present: false }
  let version: string | undefined
  try {
    const result = spawnSync(path, [...MESH_HOST_VERSION_ARGS], {
      encoding: "utf8",
      timeout: 1000,
      maxBuffer: 65536,
      stdio: ["ignore", "pipe", "pipe"],
    })
    if (result.status === 0) {
      version = sanitizeVersionText(String(result.stdout ?? "")) ?? sanitizeVersionText(String(result.stderr ?? ""))
    }
  } catch {
    version = undefined
  }
  return { binary: MESH_HOST_BINARY, present: true, path, ...(version !== undefined ? { version } : {}) }
}

function normalizeHostProbeResult(raw: MeshHostProbeResult): MeshHostPresence {
  if (typeof raw === "boolean") return { binary: MESH_HOST_BINARY, present: raw }
  if (typeof raw === "string") {
    const version = sanitizeVersionText(raw)
    return version !== undefined
      ? { binary: MESH_HOST_BINARY, present: true, version }
      : { binary: MESH_HOST_BINARY, present: false }
  }
  if (!isRecord(raw)) return { binary: MESH_HOST_BINARY, present: false }
  const path = strField(raw["path"])
  const version = sanitizeVersionText(raw["version"] ?? undefined)
  const present =
    typeof raw["present"] === "boolean"
      ? raw["present"]
      : typeof raw["found"] === "boolean"
        ? raw["found"]
        : path !== undefined || version !== undefined
  return {
    binary: MESH_HOST_BINARY,
    present,
    ...(path !== undefined ? { path } : {}),
    ...(version !== undefined ? { version } : {}),
  }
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

const SYNC_SERVICE_KEYS = ["sync", "sync.engine", "sync.port", "sync.status"] as const
const DEVICE_BOOTSTRAP_SERVICE_KEYS = ["device-bootstrap", "device-bootstrap.status", "device-bootstrap.port"] as const

function toDeviceSummary(rec: DeviceRecord): MeshDeviceSummary {
  return {
    deviceID: rec.deviceID,
    ...(rec.name !== undefined ? { name: rec.name } : {}),
    ...(rec.host !== undefined ? { host: rec.host } : {}),
    enrolledAt: rec.enrolledAt,
    ...(rec.lastSeenAt !== undefined ? { lastSeenAt: rec.lastSeenAt } : {}),
  }
}

const PAIR_REFUSAL_RESULT: MeshRefusalResult = {
  ok: false,
  refused: true,
  error: MESH_PAIR_REFUSAL,
  guidance: MESH_PAIR_GUIDANCE,
}

const REVOKE_REFUSAL_RESULT: MeshRefusalResult = {
  ok: false,
  refused: true,
  error: MESH_REVOKE_REFUSAL,
  guidance: MESH_REVOKE_GUIDANCE,
}

export function createMeshPairingFeature(deps: MeshPairingDeps = {}): MicroFeature {
  const probe: MeshHostProbe =
    deps.hostProbe ?? deps.probeHost ?? deps.dorifaceHostProbe ?? deps.probeDorifaceHost ?? deps.hostPresenceProbe ?? defaultMeshHostProbe
  const loadDevices: MeshRegistryLoader = deps.loadRegistry ?? deps.registryLoader ?? loadRegistry

  return defineFeature({
    name: "mesh-pairing",
    apiVersion: 1,
    provides: ["mesh-roster"],
    requires: ["sync", "device-bootstrap"],
    claims: { tools: [...MESH_PAIRING_TOOLS] },
    init(ctx?: FeatureContext) {
      const resolveAgentDir = (): string => deps.agentDir ?? ctx?.paths?.agentDir ?? canonicalAgentDir()

      async function resolveHost(): Promise<{ host: MeshHostPresence; probeError?: string }> {
        try {
          return { host: normalizeHostProbeResult(await probe()) }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          return {
            host: { binary: MESH_HOST_BINARY, present: false },
            probeError: detail.replace(/\s+/g, " ").slice(0, 120),
          }
        }
      }

      async function status(): Promise<MeshStatus> {
        const agentDir = resolveAgentDir()
        const degradedReasons: string[] = []
        const lines: string[] = []

        const { host, probeError } = await resolveHost()
        if (host.present) {
          const pathText = host.path !== undefined ? ` at ${host.path}` : ""
          const versionText = host.version !== undefined ? ` (version ${host.version})` : ""
          lines.push(`${MESH_HOST_BINARY}: present${pathText}${versionText}`)
        } else if (probeError !== undefined) {
          const reason = `degraded: ${MESH_HOST_BINARY} presence probe failed: ${probeError}`
          degradedReasons.push(reason)
          lines.push(reason)
        } else {
          const reason = `degraded: ${MESH_HOST_BINARY} binary not found on PATH; mesh ceremonies are unavailable until ${MESH_HOST_BINARY} is installed (upstream installer)`
          degradedReasons.push(reason)
          lines.push(reason)
        }

        const regPath = registryPath(agentDir)
        const registryPresent = existsSync(regPath)
        let devices: MeshDeviceSummary[] = []
        let registryError: string | undefined
        try {
          const loaded = await loadDevices(agentDir)
          devices = loaded.map(toDeviceSummary)
        } catch {
          registryError = "device registry unreadable"
          const reason = `degraded: device registry unreadable at ${regPath}`
          degradedReasons.push(reason)
          lines.push(reason)
        }
        lines.push(`mesh: ${devices.length} device(s) enrolled in daemon registry`)

        const rosterPath = meshRosterPath(agentDir)
        const rosterPresent = existsSync(rosterPath)
        let roster: MeshRosterRecord[] = []
        if (rosterPresent) {
          let text = ""
          try {
            text = readFileSync(rosterPath, "utf8")
          } catch {
            text = ""
          }
          const parsed = parseRosterWithStats(text)
          roster = parsed.records
          if (parsed.skipped > 0) {
            const reason = `degraded: mesh roster has ${parsed.skipped} unreadable line(s); skipped`
            degradedReasons.push(reason)
            lines.push(reason)
          }
        }
        lines.push(`mesh: ${roster.length} roster record(s) at ${rosterPath}`)
        for (const record of roster) {
          if (record.fingerprint !== undefined) {
            lines.push(`roster ${record.deviceID ?? "(unknown device)"}: fingerprint ${record.fingerprint}`)
          }
        }

        return {
          ok: true,
          agentDir,
          degraded: degradedReasons.length > 0,
          degradedReasons,
          lines,
          host,
          hostPresent: host.present,
          devices,
          deviceCount: devices.length,
          registryPresent,
          ...(registryError !== undefined ? { registryError } : {}),
          roster,
          rosterCount: roster.length,
          rosterPath,
          rosterPresent,
          syncPresent: servicePresent(ctx, SYNC_SERVICE_KEYS),
          deviceBootstrapPresent: servicePresent(ctx, DEVICE_BOOTSTRAP_SERVICE_KEYS),
        }
      }

      setService(ctx, "mesh-roster", { status })
      setService(ctx, "mesh-pairing", { status })
      setService(ctx, "mesh-pairing.status", { status })

      const meshStatus: V1ToolDefinition = {
        description:
          "Report mesh status (read-only, works without a TTY): enrolled devices from the daemon device registry, the mesh roster from <agentDir>/mesh/records.jsonl when present, and doriface-host presence/version. Absent doriface-host is reported as degraded:true naming the missing binary, not as an error. Pairing secrets and registry pubkeys never appear in the result.",
        args: {},
        async execute() {
          return status()
        },
      }

      const meshPair: V1ToolDefinition = {
        description:
          "Refuses in-plugin by design: mesh pairing is a TTY-only ceremony. Run omo-port mesh pair in a terminal; it drives the external doriface-host binary. No arguments are acted on and no secret material is accepted or echoed.",
        args: { deviceID: { type: "string" }, name: { type: "string" } },
        async execute() {
          return { ...PAIR_REFUSAL_RESULT }
        },
      }

      const meshRevoke: V1ToolDefinition = {
        description:
          "Refuses in-plugin by design: mesh revocation is a TTY-only ceremony. Run omo-port mesh revoke in a terminal; it drives the external doriface-host binary. No arguments are acted on and no secret material is accepted or echoed.",
        args: { deviceID: { type: "string" } },
        async execute() {
          return { ...REVOKE_REFUSAL_RESULT }
        },
      }

      return {
        tools: {
          mesh_status: meshStatus,
          mesh_pair: meshPair,
          mesh_revoke: meshRevoke,
        },
      }
    },
  })
}
