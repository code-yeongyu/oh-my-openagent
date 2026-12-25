import { spawnSync } from "node:child_process"
import { createSocket } from "node:dgram"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import type { FeatureContext, MicroFeature } from "../kernel/micro-feature.ts"
import { classifyTier } from "./computer-use.ts"

export type ColdWakeVia = "systemd" | "ssh" | "wol"

export interface ColdWakeTarget {
  deviceID?: string
  host?: string
  mac?: string
  via?: ColdWakeVia
  unit?: string
  __userConfirmed?: boolean
}

export interface ColdWakeStatus {
  daemonPresent: boolean
  hostService: string | null
  lastWakeAt?: string
  reason?: string
}

export interface ColdWakeResult {
  ok: boolean
  error?: string
  via?: ColdWakeVia
  unit?: string
  host?: string
  mac?: string
  deviceID?: string
  wokeAt?: string
  output?: string
}

export interface ColdWakePort {
  status(): Promise<ColdWakeStatus>
  wake(target: ColdWakeTarget): Promise<ColdWakeResult>
}

/** spawnSync-shaped result: exit status plus captured output (or a spawn error). */
export interface ColdWakeRunResult {
  status?: number | null
  stdout?: string | Uint8Array
  stderr?: string | Uint8Array
  error?: unknown
}

export type ColdWakeRunner = (command: string, args: readonly string[]) => ColdWakeRunResult | Promise<ColdWakeRunResult>

/** Sends one Wake-on-LAN magic packet. Default sends UDP to the broadcast address. */
export type ColdWakeWolSend = (packet: Uint8Array, address: string, port: number) => void | Promise<void>

export interface ColdWakeDevice {
  deviceID: string
  host?: string
  mac?: string
  via?: ColdWakeVia
  unit?: string
}

export interface ColdWakeDeps {
  runner?: ColdWakeRunner
  run?: ColdWakeRunner
  commandRunner?: ColdWakeRunner
  spawnSyncImpl?: ColdWakeRunner
  wolSend?: ColdWakeWolSend
  dgramSend?: ColdWakeWolSend
  sendWol?: ColdWakeWolSend
  wolSender?: ColdWakeWolSend
  agentDir?: string
  devicesPath?: string
  registryPath?: string
  /** Injected device registry, used instead of reading devicesPath. */
  devices?: readonly ColdWakeDevice[]
  registry?: unknown
  readFile?: (path: string) => Promise<string>
  unit?: string
  hostService?: string
  broadcastAddress?: string
  wolBroadcast?: string
  wolPort?: number
  timeoutMs?: number
  now?: () => string
}

export interface ColdWakeFeatureDeps extends ColdWakeDeps {
  port?: ColdWakePort
}

export const DEFAULT_COLD_WAKE_UNIT = "omo-port-session-host.service"
export const COLD_WAKE_TOOLS = ["cold_wake_status", "cold_wake"] as const
export const COLD_WAKE_CONFIRMATION_ERROR = "cold wake requires user confirmation"
export const COLD_WAKE_BROADCAST_ADDRESS = "255.255.255.255"
export const COLD_WAKE_WOL_PORT = 9

const COLD_WAKE_VIAS = new Set<string>(["systemd", "ssh", "wol"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function errorCode(err: unknown): string | undefined {
  if (!isRecord(err)) return undefined
  return typeof err.code === "string" ? err.code : undefined
}

function strField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function validVia(value: unknown): ColdWakeVia | undefined {
  return typeof value === "string" && COLD_WAKE_VIAS.has(value) ? (value as ColdWakeVia) : undefined
}

function outputText(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  return ""
}

export function parseMacAddress(mac: string): Uint8Array | undefined {
  const clean = mac.trim().replace(/[:-]/g, "")
  if (!/^[0-9a-fA-F]{12}$/.test(clean)) return undefined
  const bytes = new Uint8Array(6)
  for (let i = 0; i < 6; i++) bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** Wake-on-LAN magic packet: 6 x 0xFF bytes, then the MAC address repeated 16 times. */
export function buildMagicPacket(mac: string): Uint8Array {
  const addr = parseMacAddress(mac)
  if (addr === undefined) throw new Error(`invalid mac address: ${mac}`)
  const packet = Buffer.alloc(6 + 16 * 6)
  packet.fill(0xff, 0, 6)
  for (let i = 0; i < 16; i++) packet.set(addr, 6 + i * 6)
  return packet
}

function normalizeMacKey(mac: string): string {
  return mac.trim().toLowerCase().replace(/[:-]/g, "")
}

function normalizeDevice(raw: unknown, fallbackID?: string): ColdWakeDevice | undefined {
  if (!isRecord(raw)) return undefined
  const deviceID = strField(raw.deviceID) ?? strField(raw.id) ?? strField(raw.deviceId) ?? fallbackID
  if (deviceID === undefined) return undefined
  const host = strField(raw.host) ?? strField(raw.hostname)
  const mac = strField(raw.mac) ?? strField(raw.macAddress)
  const unit = strField(raw.unit) ?? strField(raw.systemdUnit) ?? strField(raw.hostService)
  const via = validVia(raw.via) ?? validVia(raw.transport)
  return {
    deviceID,
    ...(host !== undefined ? { host } : {}),
    ...(mac !== undefined ? { mac } : {}),
    ...(via !== undefined ? { via } : {}),
    ...(unit !== undefined ? { unit } : {}),
  }
}

function parseRegistry(raw: unknown): ColdWakeDevice[] {
  if (Array.isArray(raw)) {
    return raw.map((entry) => normalizeDevice(entry)).filter((d): d is ColdWakeDevice => d !== undefined)
  }
  if (!isRecord(raw)) return []
  if (Array.isArray(raw.devices)) {
    return raw.devices.map((entry) => normalizeDevice(entry)).filter((d): d is ColdWakeDevice => d !== undefined)
  }
  const single = normalizeDevice(raw)
  if (single !== undefined && (strField(raw.deviceID) !== undefined || strField(raw.id) !== undefined)) return [single]
  const fromMap = Object.entries(raw)
    .map(([key, value]) => normalizeDevice(value, key))
    .filter((d): d is ColdWakeDevice => d !== undefined)
  return fromMap.length > 0 ? fromMap : single !== undefined ? [single] : []
}

interface RegistryLoad {
  present: boolean
  devices: ColdWakeDevice[]
  error?: string
}

function defaultRunner(timeoutMs: number): ColdWakeRunner {
  return (command, args) => {
    const result = spawnSync(command, [...args], { encoding: "utf8", timeout: timeoutMs })
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
  }
}

function defaultWolSend(packet: Uint8Array, address: string, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = createSocket("udp4")
    const done = (err?: Error): void => {
      try { socket.close() } catch { void 0 }
      if (err !== undefined) reject(err)
      else resolve()
    }
    socket.once("error", done)
    try {
      socket.setBroadcast(true)
    } catch (err) {
      done(err instanceof Error ? err : new Error(errorText(err)))
      return
    }
    socket.send(Buffer.from(packet), port, address, (err) => done(err ?? undefined))
  })
}

interface NormalizedRun {
  status?: number | null
  stdout: string
  stderr: string
  error?: string
}

function normalizeRun(raw: unknown): NormalizedRun {
  if (typeof raw === "string") return { status: 0, stdout: raw, stderr: "" }
  if (raw instanceof Uint8Array) return { status: 0, stdout: outputText(raw), stderr: "" }
  // A recording fake may return nothing; treat that as a successful run with no output.
  if (!isRecord(raw)) return { status: 0, stdout: "", stderr: "" }
  const error = raw.error !== undefined && raw.error !== null ? errorText(raw.error) : undefined
  return {
    status: typeof raw.status === "number" || raw.status === null ? raw.status : undefined,
    stdout: outputText(raw.stdout),
    stderr: outputText(raw.stderr),
    ...(error !== undefined ? { error } : {}),
  }
}

function isValidHost(host: string): boolean {
  // argv is passed without a shell, so the real risk is ssh option injection via a leading dash.
  return host !== "" && !host.startsWith("-") && !/[\s;|&$`"'\\]/.test(host)
}

function isValidUnit(unit: string): boolean {
  return unit !== "" && !unit.startsWith("-") && /^[A-Za-z0-9_.:@-]+$/.test(unit)
}

export class LocalColdWakePort implements ColdWakePort {
  readonly unit: string
  readonly devicesPath?: string
  private readonly runner: ColdWakeRunner
  private readonly wolSend: ColdWakeWolSend
  private readonly readFileImpl: (path: string) => Promise<string>
  private readonly injectedDevices?: readonly ColdWakeDevice[]
  private readonly injectedRegistry?: unknown
  private readonly broadcastAddress: string
  private readonly wolPort: number
  private readonly now: () => string
  private lastWakeAt?: string

  constructor(deps: ColdWakeDeps = {}) {
    this.unit = deps.unit ?? deps.hostService ?? DEFAULT_COLD_WAKE_UNIT
    this.runner = deps.runner ?? deps.run ?? deps.commandRunner ?? deps.spawnSyncImpl ?? defaultRunner(deps.timeoutMs ?? 15000)
    this.wolSend = deps.wolSend ?? deps.dgramSend ?? deps.sendWol ?? deps.wolSender ?? defaultWolSend
    this.readFileImpl = deps.readFile ?? ((path: string) => readFile(path, "utf8"))
    this.injectedDevices = deps.devices
    this.injectedRegistry = deps.registry
    this.devicesPath = deps.devicesPath ?? deps.registryPath ?? (deps.agentDir !== undefined ? join(deps.agentDir, "devices.json") : undefined)
    this.broadcastAddress = deps.broadcastAddress ?? deps.wolBroadcast ?? COLD_WAKE_BROADCAST_ADDRESS
    this.wolPort = deps.wolPort ?? COLD_WAKE_WOL_PORT
    this.now = deps.now ?? (() => new Date().toISOString())
  }

  async status(): Promise<ColdWakeStatus> {
    const last = this.lastWakeAt !== undefined ? { lastWakeAt: this.lastWakeAt } : {}
    const probe = await this.runCommand("systemctl", ["--user", "show", this.unit, "--property=LoadState,ActiveState"])
    if (!probe.ok) return { daemonPresent: false, hostService: null, reason: probe.error, ...last }
    const loadState = probe.output.split(/\r?\n/).map((line) => line.trim()).find((line) => line.startsWith("LoadState="))?.slice("LoadState=".length)
    if (loadState === "loaded") return { daemonPresent: true, hostService: this.unit, ...last }
    return {
      daemonPresent: false,
      hostService: null,
      reason: `host service ${this.unit} is not loaded${loadState !== undefined ? ` (LoadState=${loadState})` : ""}`,
      ...last,
    }
  }

  async wake(target: ColdWakeTarget): Promise<ColdWakeResult> {
    // Cold wake launches a host service: write tier by construction (classifyTier
    // fails closed to "write" for unknowns). Write tier needs explicit confirmation.
    const tier = classifyTier("launch session host")
    if (tier !== "read" && target?.__userConfirmed !== true) {
      return { ok: false, error: COLD_WAKE_CONFIRMATION_ERROR }
    }
    if (target.via !== undefined && validVia(target.via) === undefined) {
      return { ok: false, error: `invalid via: ${String(target.via)}` }
    }

    let deviceID = strField(target.deviceID)
    let host = strField(target.host)
    let mac = strField(target.mac)
    let unit = strField(target.unit)
    let via = validVia(target.via)

    const registry = await this.loadRegistry()
    if (registry.error !== undefined) return { ok: false, error: registry.error }

    let resolved: ColdWakeDevice | undefined
    if (registry.present) {
      if (deviceID !== undefined) {
        resolved = registry.devices.find((d) => d.deviceID === deviceID)
        if (resolved === undefined) return { ok: false, error: `unknown device: ${deviceID}` }
      } else if (host !== undefined) {
        resolved = registry.devices.find((d) => d.host === host)
        if (resolved === undefined) return { ok: false, error: `unknown device host: ${host}` }
      } else if (mac !== undefined) {
        resolved = registry.devices.find((d) => d.mac !== undefined && normalizeMacKey(d.mac) === normalizeMacKey(mac!))
        if (resolved === undefined) return { ok: false, error: `unknown device mac: ${mac}` }
      }
      // An empty target wakes this device (the local systemd path below).
      if (resolved !== undefined) {
        // Enrolled values are authoritative for address/unit; the caller may still pick `via`.
        if (resolved.host !== undefined) host = resolved.host
        if (resolved.mac !== undefined) mac = resolved.mac
        if (resolved.unit !== undefined) unit = resolved.unit
        deviceID = resolved.deviceID
        via ??= resolved.via
      }
    } else if (deviceID !== undefined && host === undefined && mac === undefined) {
      return { ok: false, error: `unknown device: ${deviceID} (no device registry; supply host or mac)` }
    }

    via ??= resolved?.via ?? (mac !== undefined && host === undefined ? "wol" : host !== undefined ? "ssh" : "systemd")
    unit ??= this.unit

    if (via === "wol") {
      if (mac === undefined) return { ok: false, error: "wol wake requires mac" }
      let packet: Uint8Array
      try {
        packet = buildMagicPacket(mac)
      } catch (err) {
        return { ok: false, error: errorText(err) }
      }
      try {
        await this.wolSend(packet, this.broadcastAddress, this.wolPort)
      } catch (err) {
        return { ok: false, error: errorText(err), via, mac, ...(deviceID !== undefined ? { deviceID } : {}) }
      }
      this.lastWakeAt = this.now()
      return { ok: true, via, mac, ...(deviceID !== undefined ? { deviceID } : {}), wokeAt: this.lastWakeAt }
    }

    if (!isValidUnit(unit)) return { ok: false, error: `invalid unit: ${unit}` }

    if (via === "ssh") {
      if (host === undefined) return { ok: false, error: "ssh wake requires host" }
      if (!isValidHost(host)) return { ok: false, error: `invalid host: ${host}` }
      const run = await this.runCommand("ssh", ["-o", "BatchMode=yes", host, "systemctl", "--user", "start", unit])
      if (!run.ok) return { ok: false, error: run.error, via, unit, host, ...(deviceID !== undefined ? { deviceID } : {}) }
      this.lastWakeAt = this.now()
      return { ok: true, via, unit, host, ...(deviceID !== undefined ? { deviceID } : {}), wokeAt: this.lastWakeAt, ...(run.output !== "" ? { output: run.output } : {}) }
    }

    const run = await this.runCommand("systemctl", ["--user", "start", unit])
    if (!run.ok) return { ok: false, error: run.error, via, unit, ...(deviceID !== undefined ? { deviceID } : {}) }
    this.lastWakeAt = this.now()
    return { ok: true, via, unit, ...(deviceID !== undefined ? { deviceID } : {}), wokeAt: this.lastWakeAt, ...(run.output !== "" ? { output: run.output } : {}) }
  }

  private async loadRegistry(): Promise<RegistryLoad> {
    if (this.injectedDevices !== undefined) return { present: true, devices: [...this.injectedDevices] }
    if (this.injectedRegistry !== undefined) return { present: true, devices: parseRegistry(this.injectedRegistry) }
    if (this.devicesPath === undefined) return { present: false, devices: [] }
    let text: string
    try {
      text = await this.readFileImpl(this.devicesPath)
    } catch (err) {
      if (errorCode(err) === "ENOENT") return { present: false, devices: [] }
      return { present: true, devices: [], error: `invalid device registry at ${this.devicesPath}: ${errorText(err)}` }
    }
    try {
      return { present: true, devices: parseRegistry(JSON.parse(text) as unknown) }
    } catch (err) {
      return { present: true, devices: [], error: `invalid device registry at ${this.devicesPath}: ${errorText(err)}` }
    }
  }

  private async runCommand(command: string, args: readonly string[]): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
    let raw: unknown
    try {
      raw = await this.runner(command, args)
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
    const result = normalizeRun(raw)
    const detail = result.stderr.trim() !== "" ? result.stderr.trim() : result.stdout.trim()
    if (result.error !== undefined) {
      return { ok: false, error: `${command} failed: ${result.error}${detail !== "" ? `: ${detail}` : ""}` }
    }
    if (typeof result.status === "number" && result.status !== 0) {
      return { ok: false, error: `${command} exited ${result.status}${detail !== "" ? `: ${detail}` : ""}` }
    }
    const output = [result.stdout.trim(), result.stderr.trim()].filter((part) => part !== "").join("\n")
    return { ok: true, output }
  }
}

export function createColdWakePort(deps: ColdWakeDeps = {}): ColdWakePort {
  return new LocalColdWakePort(deps)
}

export function createColdWakeFeature(deps: ColdWakeFeatureDeps = {}): MicroFeature {
  let port: ColdWakePort = deps.port ?? createColdWakePort(deps)

  const coldWakeStatus: V1ToolDefinition = {
    description: "Report cold-wake status for this host: whether the session-host service is loaded and when this plugin last woke a device. Read-only.",
    args: {},
    async execute() {
      return port.status()
    },
  }

  const coldWake: V1ToolDefinition = {
    description: "Wake a cold device so it can receive sessions again: start its session-host service locally (systemd), over ssh, or by Wake-on-LAN magic packet. Write tier: requires __userConfirmed=true. When a device registry exists at <agentDir>/devices.json, targets must be enrolled devices from it.",
    args: {
      deviceID: { type: "string" },
      host: { type: "string" },
      mac: { type: "string" },
      via: { type: "string", enum: ["systemd", "ssh", "wol"] },
      unit: { type: "string" },
      __userConfirmed: { type: "boolean" },
    },
    async execute(args) {
      if (args.via !== undefined && validVia(args.via) === undefined) {
        return { ok: false, error: `invalid via: ${String(args.via)}` }
      }
      return port.wake({
        ...(typeof args.deviceID === "string" ? { deviceID: args.deviceID } : {}),
        ...(typeof args.host === "string" ? { host: args.host } : {}),
        ...(typeof args.mac === "string" ? { mac: args.mac } : {}),
        ...(validVia(args.via) !== undefined ? { via: validVia(args.via) } : {}),
        ...(typeof args.unit === "string" ? { unit: args.unit } : {}),
        __userConfirmed: args.__userConfirmed === true,
      })
    },
  }

  return {
    name: "cold-wake",
    apiVersion: 1,
    provides: ["cold-wake"],
    requires: ["device-bootstrap"],
    claims: { tools: [...COLD_WAKE_TOOLS] },
    init(ctx: FeatureContext) {
      if (deps.port === undefined) {
        port = createColdWakePort({ ...deps, agentDir: deps.agentDir ?? ctx.paths.agentDir })
      }
      ctx.services.set("cold-wake.port", port)
      return { tools: { cold_wake_status: coldWakeStatus, cold_wake: coldWake } }
    },
  }
}
