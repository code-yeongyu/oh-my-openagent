import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { SYNC_CONTRACT_VERSION } from "@oh-my-opencode/memory-core/sync-capabilities"
import { canonicalAgentDir } from "../kernel/paths.ts"
import { deviceKeysPath, devicePubkeyPath, ensureDeviceKeys, type StoredDeviceKeys } from "./sync-e2ee.ts"

// Sync ceremonies for the companion CLI only. The ceremonies contact no
// network themselves; they persist a phase state machine under
// <agentDir>/sync-state.json and manage the real Ed25519+X25519 device
// keypair (core keyring material via sync-e2ee ensureDeviceKeys, private
// keys in sync-keys.json mode 0600, public keys in sync-device-pubkey.json).
// The trust pin is sha256(signing || sealing public-key bytes)[:16] issued
// at approve; transport encryption itself happens in sync push/pull.
// Recover deletes the keypair files and regenerates a fresh keypair under
// the same deviceID, so the pin changes and peers must re-enroll the new
// pubkey file. Phrase content is never needed by the ceremony, never
// stored, and never echoed into output lines or the state file.

export const SYNC_TTY_REFUSAL = "TTY required; phrase ceremonies never run in tools" as const
export const CLI_SECRET_REFUSAL = "secret refused in CLI args; use interactive prompt" as const
export const SYNC_PHRASE_PROMPT = "enter sync phrase (not stored): " as const
export const SYNC_SUBCOMMANDS = ["enable", "approve", "recover", "ownership", "status"] as const
export type SyncSubcommand = (typeof SYNC_SUBCOMMANDS)[number]
export const PHRASE_PROMPT_SUBCOMMANDS: readonly SyncSubcommand[] = ["enable", "recover"]

export type SyncPhase = "awaiting-approval" | "approved" | "recovered"
export interface SyncState {
  enabled: true
  phase: SyncPhase
  deviceID: string
  createdAt: string
  trustPinFingerprint?: string
}
export type SyncReadLine = (prompt: string) => string | Promise<string>
export interface SyncCeremonyDeps {
  isTTY: boolean
  syncStateDir?: string
  homeDir?: string
  readLine?: SyncReadLine
}
export interface SyncCeremonyResult {
  code: number
  lines: string[]
}

const SECRET_FLAG_MARKERS = ["phrase", "token", "secret", "password"] as const
const PHASES: readonly SyncPhase[] = ["awaiting-approval", "approved", "recovered"]

/** True when any `--flag` token names secret material. The value is never inspected or echoed. */
export function hasSecretCliArg(args: readonly string[]): boolean {
  return args.some((arg) => {
    if (!arg.startsWith("--")) return false
    const name = arg.slice(2).split("=")[0]?.toLowerCase() ?? ""
    return SECRET_FLAG_MARKERS.some((marker) => name.includes(marker))
  })
}

export function hasExplicitSyncStateLocation(deps: Pick<SyncCeremonyDeps, "syncStateDir" | "homeDir">): boolean {
  return deps.syncStateDir !== undefined || deps.homeDir !== undefined
}

export function resolveSyncStatePath(deps: Pick<SyncCeremonyDeps, "syncStateDir" | "homeDir">): string {
  if (deps.syncStateDir !== undefined && deps.syncStateDir !== "") {
    return join(deps.syncStateDir, "sync-state.json")
  }
  // Explicit homeDir wins over env: strip HOME and the agent dir trio so
  // the canonicalAgentDir home parameter decides.
  const agentDir = deps.homeDir
    ? canonicalAgentDir(
        {
          ...process.env,
          HOME: undefined,
          OMO_CODING_AGENT_DIR: undefined,
          SENPI_CODING_AGENT_DIR: undefined,
          PI_CODING_AGENT_DIR: undefined,
        },
        deps.homeDir,
      )
    : canonicalAgentDir()
  return join(agentDir, "sync-state.json")
}

/**
 * Device key fingerprint (enrollment pin): first 16 hex chars of
 * sha256(signingBytes || sealingBytes) over the raw 32-byte Ed25519 signing
 * and X25519 sealing public keys from sync-device-pubkey.json.
 */
export function deviceKeyFingerprintFor(publicKeys: { signing: string; sealing: string }): string {
  const signing = Buffer.from(publicKeys.signing, "base64url")
  const sealing = Buffer.from(publicKeys.sealing, "base64url")
  if (signing.length !== 32 || sealing.length !== 32) throw new Error("device public keys must decode to 32 bytes")
  return createHash("sha256").update(Buffer.concat([signing, sealing])).digest("hex").slice(0, 16)
}

/** Trust pin fingerprint for a device pubkey: same derivation as deviceKeyFingerprintFor. */
export function trustPinFingerprintFor(publicKeys: { signing: string; sealing: string }): string {
  return deviceKeyFingerprintFor(publicKeys)
}

function resolveAgentDir(deps: SyncCeremonyDeps): string {
  return dirname(resolveSyncStatePath(deps))
}

function writeDevicePubkeyFile(agentDir: string, stored: StoredDeviceKeys): void {
  const pubkeyPath = devicePubkeyPath(agentDir)
  mkdirSync(dirname(pubkeyPath), { recursive: true })
  const tmpPath = `${pubkeyPath}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(
      tmpPath,
      `${JSON.stringify({ deviceID: stored.deviceID, signing: stored.signing, sealing: stored.sealing }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o644 },
    )
    renameSync(tmpPath, pubkeyPath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseSyncState(raw: unknown): SyncState | null {
  if (!isRecord(raw)) return null
  if (raw["enabled"] !== true) return null
  const phase = raw["phase"]
  if (typeof phase !== "string" || !(PHASES as readonly string[]).includes(phase)) return null
  const deviceID = raw["deviceID"]
  if (typeof deviceID !== "string" || deviceID === "") return null
  const createdAt = raw["createdAt"]
  if (typeof createdAt !== "string" || createdAt === "") return null
  const pin = raw["trustPinFingerprint"]
  if (pin !== undefined && (typeof pin !== "string" || !/^[0-9a-f]{16}$/.test(pin))) return null
  const state: SyncState = { enabled: true, phase: phase as SyncPhase, deviceID, createdAt }
  if (typeof pin === "string") state.trustPinFingerprint = pin
  return state
}

type ReadSyncStateResult = { kind: "absent" } | { kind: "ok"; state: SyncState } | { kind: "invalid" }

export function readSyncState(statePath: string): ReadSyncStateResult {
  if (!existsSync(statePath)) return { kind: "absent" }
  try {
    const state = parseSyncState(JSON.parse(readFileSync(statePath, "utf8")) as unknown)
    return state === null ? { kind: "invalid" } : { kind: "ok", state }
  } catch {
    return { kind: "invalid" }
  }
}

function writeSyncState(statePath: string, state: SyncState): void {
  mkdirSync(dirname(statePath), { recursive: true })
  const tmpPath = `${statePath}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    renameSync(tmpPath, statePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

function promptForPhrase(deps: SyncCeremonyDeps): void {
  if (!deps.readLine) return
  try {
    // The returned phrase is discarded on purpose: not stored, not displayed.
    void Promise.resolve(deps.readLine(SYNC_PHRASE_PROMPT)).catch(() => {})
  } catch {
    // Phrase content is not needed by the ceremony.
  }
}

function ok(lines: string[]): SyncCeremonyResult {
  return { code: 0, lines }
}

function refuse(line: string): SyncCeremonyResult {
  return { code: 1, lines: [line] }
}

function contractLine(): string {
  return `sync contract: ${SYNC_CONTRACT_VERSION}`
}

function pinLine(state: SyncState): string[] {
  return state.trustPinFingerprint
    ? [`device key fingerprint (enrollment pin; transport encryption via sync push/pull): ${state.trustPinFingerprint}`]
    : []
}

function persistOrRefuse(sub: SyncSubcommand, statePath: string, state: SyncState): SyncCeremonyResult | null {
  try {
    writeSyncState(statePath, state)
    return null
  } catch {
    return refuse(`sync ${sub}: refused; sync state could not be written`)
  }
}

export function runSyncCeremony(
  sub: SyncSubcommand,
  argsAfterSub: readonly string[],
  deps: SyncCeremonyDeps,
): SyncCeremonyResult {
  if (hasSecretCliArg(argsAfterSub)) return refuse(CLI_SECRET_REFUSAL)
  const statePath = resolveSyncStatePath(deps)

  if (sub === "status") {
    // Status is a read. It is TTY-free for callers that supply an explicit
    // state location; a bare non-TTY status call keeps the legacy refusal.
    if (!deps.isTTY && !hasExplicitSyncStateLocation(deps)) return refuse(SYNC_TTY_REFUSAL)
    const read = readSyncState(statePath)
    if (read.kind === "absent") return ok(["sync status: disabled"])
    if (read.kind === "invalid") return refuse("sync status: refused; sync state unreadable")
    return ok([
      "sync status: enabled",
      `sync phase: ${read.state.phase}`,
      `deviceID: ${read.state.deviceID}`,
      ...pinLine(read.state),
      contractLine(),
    ])
  }

  if (!deps.isTTY) return refuse(SYNC_TTY_REFUSAL)

  const read = readSyncState(statePath)

  if (sub === "enable") {
    if (read.kind === "invalid") return refuse("sync enable: refused; sync state unreadable")
    if (read.kind === "ok") return refuse(`sync enable: refused; sync already enabled (phase: ${read.state.phase})`)
    promptForPhrase(deps)
    const agentDir = resolveAgentDir(deps)
    let stored: StoredDeviceKeys
    try {
      // Real Ed25519+X25519 device keypair (core keyring). Adopting an
      // existing keypair keeps one deviceID across ceremonies and push/pull.
      stored = ensureDeviceKeys(agentDir)
      writeDevicePubkeyFile(agentDir, stored)
    } catch {
      return refuse("sync enable: refused; device keys could not be created")
    }
    const state: SyncState = {
      enabled: true,
      phase: "awaiting-approval",
      deviceID: stored.deviceID,
      createdAt: new Date().toISOString(),
    }
    const writeError = persistOrRefuse(sub, statePath, state)
    if (writeError) return writeError
    return ok([
      "sync enable: enabled (device keypair generated; enrollment pin issued on approve; transport encryption via sync push/pull)",
      `sync phase: ${state.phase}`,
      `deviceID: ${state.deviceID}`,
      contractLine(),
    ])
  }

  if (read.kind === "invalid") return refuse(`sync ${sub}: refused; sync state unreadable`)
  if (read.kind === "absent") {
    const expected = sub === "approve" ? "awaiting-approval" : sub === "recover" ? "approved" : "approved or recovered"
    return refuse(`sync ${sub}: refused; sync not enabled (expected phase: ${expected})`)
  }
  const state = read.state

  if (sub === "approve") {
    if (state.phase !== "awaiting-approval") {
      return refuse(`sync approve: refused; expected phase: awaiting-approval, actual phase: ${state.phase}`)
    }
    const agentDir = resolveAgentDir(deps)
    let stored: StoredDeviceKeys
    try {
      stored = ensureDeviceKeys(agentDir, state.deviceID)
      writeDevicePubkeyFile(agentDir, stored)
    } catch {
      return refuse("sync approve: refused; device keys unavailable")
    }
    // Approved phase is the enrollment-ready state: the pubkey-derived pin
    // is stored, and this device's pubkey file can be enrolled by peers.
    const next: SyncState = {
      ...state,
      phase: "approved",
      trustPinFingerprint: deviceKeyFingerprintFor(stored),
    }
    const writeError = persistOrRefuse(sub, statePath, next)
    if (writeError) return writeError
    return ok([
      "sync approve: approved (enrollment-ready; transport encryption via sync push/pull)",
      `sync phase: ${next.phase}`,
      `deviceID: ${next.deviceID}`,
      ...pinLine(next),
      contractLine(),
    ])
  }

  if (sub === "recover") {
    if (state.phase !== "approved") {
      return refuse(`sync recover: refused; expected phase: approved, actual phase: ${state.phase}`)
    }
    promptForPhrase(deps)
    const agentDir = resolveAgentDir(deps)
    let stored: StoredDeviceKeys
    try {
      // Rotate by regenerating the keypair: the deviceID stays stable, the
      // pubkey (and therefore the pin) changes, and peers must re-enroll the
      // new sync-device-pubkey.json because old space-key wraps no longer open.
      rmSync(deviceKeysPath(agentDir), { force: true })
      rmSync(devicePubkeyPath(agentDir), { force: true })
      stored = ensureDeviceKeys(agentDir, state.deviceID)
    } catch {
      return refuse("sync recover: refused; device keys could not be rotated")
    }
    const next: SyncState = { ...state, phase: "recovered", trustPinFingerprint: deviceKeyFingerprintFor(stored) }
    const writeError = persistOrRefuse(sub, statePath, next)
    if (writeError) return writeError
    return ok([
      "sync recover: recovered (device keypair rotated, same deviceID; transport encryption via sync push/pull)",
      `sync phase: ${next.phase}`,
      `deviceID: ${next.deviceID}`,
      ...pinLine(next),
      contractLine(),
    ])
  }

  // ownership
  if (state.phase === "awaiting-approval") {
    return refuse(`sync ownership: refused; expected phase: approved or recovered, actual phase: ${state.phase}`)
  }
  if (!state.trustPinFingerprint) {
    return refuse(`sync ownership: refused; device key fingerprint missing (phase: ${state.phase})`)
  }
  return ok([
    `sync ownership: owner deviceID: ${state.deviceID}`,
    `sync phase: ${state.phase}`,
    ...pinLine(state),
    contractLine(),
  ])
}
