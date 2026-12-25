import { spawnSync } from "node:child_process"
import { createSocket } from "node:dgram"

export type WakeVia = "systemd" | "ssh" | "wol"

export interface WakeRunResult {
  status?: number | null
  stdout?: string | Buffer | null
  stderr?: string | Buffer | null
  error?: Error | null
}

/** spawnSync-shaped runner: (command, args) -> {status, stdout, stderr, error}. */
export type WakeRunner = (command: string, args: string[]) => WakeRunResult | Promise<WakeRunResult>

/** Injectable UDP sender for Wake-on-LAN (the parsed dgram send shape). */
export type WakeSendFn = (packet: Buffer, port: number, address: string) => Promise<void> | void

export interface WakeDeviceOptions {
  via: WakeVia
  unit?: string
  host?: string
  mac?: string
  runner?: WakeRunner
  sendFn?: WakeSendFn
}

export interface WakeResult {
  ok: boolean
  detail: string
}

export const DEFAULT_WAKE_UNIT = "omo-port-session-host.service"
export const WOL_BROADCAST = "255.255.255.255"
export const WOL_PORT = 9

function defaultRunner(command: string, args: string[]): WakeRunResult {
  const result = spawnSync(command, args, { encoding: "utf8" })
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null,
  }
}

function textOf(value: string | Buffer | null | undefined): string {
  if (value === null || value === undefined) return ""
  return typeof value === "string" ? value : value.toString("utf8")
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isSafeUnit(unit: string): boolean {
  return unit !== "" && !unit.startsWith("-") && /^[A-Za-z0-9_.@-]+$/.test(unit)
}

function isSafeHost(host: string): boolean {
  // No whitespace, `=` or shell metacharacters: the host must never become an
  // ssh option (e.g. -oProxyCommand=...) or a second command.
  return host !== "" && !host.startsWith("-") && /^[A-Za-z0-9._@:\[\-]+$/.test(host)
}

/** Builds the 102-byte Wake-on-LAN magic packet for a MAC (colon or dash separated). */
export function buildMagicPacket(mac: string): Buffer {
  const octets = typeof mac === "string" ? mac.trim().split(/[:-]/) : []
  if (octets.length !== 6 || octets.some((octet) => !/^[0-9a-fA-F]{1,2}$/.test(octet))) {
    throw new Error("invalid MAC address")
  }
  const macBytes = Buffer.from(octets.map((octet) => Number.parseInt(octet, 16)))
  const packet = Buffer.alloc(102, 0xff)
  for (let repeat = 0; repeat < 16; repeat += 1) {
    macBytes.copy(packet, 6 + repeat * 6)
  }
  return packet
}

function normalizedMac(mac: string): string {
  return mac.trim().split(/[:-]/).map((octet) => octet.toLowerCase().padStart(2, "0")).join(":")
}

async function defaultSendFn(packet: Buffer, port: number, address: string): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const socket = createSocket("udp4")
    const finish = (error: Error | null): void => {
      try {
        socket.close()
      } catch {
        // Socket already closed; the send outcome stands.
      }
      if (error) rejectPromise(error)
      else resolvePromise()
    }
    socket.send(packet, 0, packet.length, port, address, (error) => finish(error ?? null))
  })
}

async function runWakeCommand(
  runner: WakeRunner,
  command: string,
  args: string[],
  label: string,
): Promise<WakeResult> {
  let result: WakeRunResult
  try {
    result = await runner(command, args)
  } catch (error) {
    return { ok: false, detail: `${label}: runner failed: ${errorMessage(error)}` }
  }
  if (result.error) {
    return { ok: false, detail: `${label}: runner failed: ${errorMessage(result.error)}` }
  }
  const status = result.status ?? 1
  if (status === 0) return { ok: true, detail: `${label}: ${command} ${args.join(" ")} exited 0` }
  const stderr = textOf(result.stderr).trim().slice(0, 200)
  const stdout = textOf(result.stdout).trim().slice(0, 200)
  const extra = stderr !== "" ? `: ${stderr}` : stdout !== "" ? `: ${stdout}` : ""
  return { ok: false, detail: `${label}: ${command} exited ${status}${extra}` }
}

/**
 * Wakes a device. Failures are data ({ok:false, detail}), never throws.
 * - systemd: `systemctl --user start <unit>` (default unit omo-port-session-host.service)
 * - ssh: `ssh <host> systemctl --user start <unit>` (fixed remote argv, host-validated)
 * - wol: magic packet to 255.255.255.255:9 via dgram (injectable sendFn)
 */
export async function wakeDevice(opts: WakeDeviceOptions): Promise<WakeResult> {
  const runner = opts.runner ?? defaultRunner
  if (opts.via === "systemd") {
    const unit = opts.unit ?? DEFAULT_WAKE_UNIT
    if (!isSafeUnit(unit)) return { ok: false, detail: `systemd: invalid unit name` }
    return runWakeCommand(runner, "systemctl", ["--user", "start", unit], "systemd")
  }
  if (opts.via === "ssh") {
    const host = opts.host ?? ""
    if (!isSafeHost(host)) return { ok: false, detail: "ssh: host required and must be a plain host or user@host" }
    const unit = opts.unit ?? DEFAULT_WAKE_UNIT
    if (!isSafeUnit(unit)) return { ok: false, detail: "ssh: invalid unit name" }
    return runWakeCommand(runner, "ssh", [host, "systemctl", "--user", "start", unit], "ssh")
  }
  if (opts.via === "wol") {
    if (typeof opts.mac !== "string" || opts.mac === "") {
      return { ok: false, detail: "wol: mac address required" }
    }
    let packet: Buffer
    try {
      packet = buildMagicPacket(opts.mac)
    } catch {
      return { ok: false, detail: "wol: invalid MAC address" }
    }
    const sendFn = opts.sendFn ?? defaultSendFn
    try {
      await sendFn(packet, WOL_PORT, WOL_BROADCAST)
    } catch (error) {
      return { ok: false, detail: `wol: send failed: ${errorMessage(error)}` }
    }
    return { ok: true, detail: `wol: magic packet sent to ${WOL_BROADCAST}:${WOL_PORT} for ${normalizedMac(opts.mac)}` }
  }
  return { ok: false, detail: `wake: unknown via ${String(opts.via)}` }
}
