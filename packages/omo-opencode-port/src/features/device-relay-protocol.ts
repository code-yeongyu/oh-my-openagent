// C8 device-relay-protocol microlith: local Ed25519 envelope signing for the
// device relay stack (research deep/26 + deep/28 C8).
//
// Reuse of @oh-my-opencode/device-service-core (its public exports only; the
// package.json exports map exposes no local-api subpaths, so framing/proof/
// limits/validators/strict-ed25519 inside the package are NOT importable):
//   - deviceServiceStateDir / deviceServiceEndpointPath / deviceServiceAbsence
//     from the "." barrel: daemon state-dir resolution and absence verdicts.
//   - makeDir / writeSecretFile / platformSecure from "./owner-only": the
//     0700 dir + 0600 temp-rename secret-write pattern for relay-keys.json.
// Everything else here is port-local crypto over node:crypto (Ed25519).

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as edSign,
  verify as edVerify,
  type KeyObject,
} from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  deviceServiceAbsence,
  deviceServiceEndpointPath,
  deviceServiceStateDir,
} from "@oh-my-opencode/device-service-core"
import { makeDir, platformSecure, writeSecretFile } from "@oh-my-opencode/device-service-core/owner-only"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"
import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"

export const RELAY_KEYS_FILE = "relay-keys.json"
export const ENVELOPE_TTL_MS = 60_000

export interface DeviceRelayStatus {
  mode: "local" | "unavailable"
  deviceID?: string
  daemonPath?: string
  reason?: string
}

export interface DeviceRelayPort {
  status(): Promise<{ mode: "local" | "unavailable"; deviceID?: string; daemonPath?: string; reason?: string }>
  signEnvelope(payload: unknown, recipientID: string): Promise<Record<string, unknown>>
  verifyEnvelope(env: Record<string, unknown>): Promise<{ valid: boolean; reason?: string }>
}

export interface DeviceEnvelope {
  v: 1
  id: string
  jti: string
  from: string
  to: string
  exp: number
  seq: number
  pub: string
  payload: unknown
  sig: string
}

export interface DeviceRelayOptions {
  agentDir?: string
  dir?: string
  deviceID?: string
  stateDir?: string
  now?: () => number
  peers?: Record<string, string> | Map<string, string>
  ttlMs?: number
}

interface StoredRelayKeys {
  v: 1
  deviceID: string
  publicKey: string
  privateKey: string
  seq: number
}

interface LoadedKeys {
  deviceID: string
  publicKey: string
  privateKey: KeyObject
  seq: number
  stored: StoredRelayKeys
  path: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== ""
}

/** Deterministic local deviceID: base64url(sha256(rawPubKey)) truncated to 22 chars (research deep/26 section 4.2). */
export function deviceIDFromPublicKey(publicKeyB64Url: string): string {
  return createHash("sha256")
    .update(Buffer.from(publicKeyB64Url, "base64url"))
    .digest()
    .toString("base64url")
    .slice(0, 22)
}

export function relayKeysPath(agentDir: string): string {
  return join(agentDir, RELAY_KEYS_FILE)
}

function canonicalJson(value: unknown): string {
  const seen = new Set<object>()
  const encode = (v: unknown): string => {
    if (v === null) return "null"
    switch (typeof v) {
      case "string":
        return JSON.stringify(v)
      case "boolean":
        return v ? "true" : "false"
      case "number":
        if (!Number.isFinite(v)) throw new Error("canonical JSON cannot encode a non-finite number")
        return JSON.stringify(v)
      case "object": {
        if (seen.has(v)) throw new Error("canonical JSON cannot encode a circular value")
        seen.add(v)
        try {
          if (Array.isArray(v)) return `[${v.map(encode).join(",")}]`
          const rec = v as Record<string, unknown>
          const parts: string[] = []
          for (const key of Object.keys(rec).sort()) {
            const field = rec[key]
            if (field === undefined) continue
            parts.push(`${JSON.stringify(key)}:${encode(field)}`)
          }
          return `{${parts.join(",")}}`
        } finally {
          seen.delete(v)
        }
      }
      default:
        throw new Error(`canonical JSON cannot encode ${typeof v}`)
    }
  }
  return encode(value)
}

function rawPublicKeyB64Url(privateKey: KeyObject): string {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" })
  if (typeof jwk.x !== "string" || jwk.x === "") throw new Error("relay signing key has no public half")
  return jwk.x
}

export class DeviceRelay implements DeviceRelayPort {
  private readonly agentDirOpt?: string
  private readonly deviceIDOverride?: string
  private readonly stateDirOpt?: string
  private readonly nowFn: () => number
  private readonly peers: Map<string, string>
  private readonly ttlMs: number
  private readonly seen = new Map<string, number>()
  private loaded: LoadedKeys | undefined
  private loading: Promise<LoadedKeys> | undefined

  constructor(opts: string | DeviceRelayOptions = {}) {
    const o: DeviceRelayOptions = typeof opts === "string" ? { agentDir: opts } : opts
    this.agentDirOpt = o.agentDir ?? o.dir
    this.deviceIDOverride = o.deviceID
    this.stateDirOpt = o.stateDir
    this.nowFn = o.now ?? Date.now
    this.peers = o.peers instanceof Map ? new Map(o.peers) : new Map(Object.entries(o.peers ?? {}))
    this.ttlMs = o.ttlMs ?? ENVELOPE_TTL_MS
  }

  /** This device's ID once keys are loaded (first status/sign/verify), else undefined. */
  get deviceID(): string | undefined {
    return this.loaded?.deviceID
  }

  /** Raw Ed25519 public key, base64url (43 chars), once keys are loaded, else undefined. */
  get publicKeyB64Url(): string | undefined {
    return this.loaded?.publicKey
  }

  async status(): Promise<DeviceRelayStatus> {
    let keys: LoadedKeys
    try {
      keys = await this.ensureKeys()
    } catch (error) {
      return { mode: "unavailable", reason: errMsg(error) }
    }
    const stateDir = this.stateDirOpt ?? deviceServiceStateDir()
    const daemonPath = deviceServiceEndpointPath(stateDir)
    if (existsSync(daemonPath)) {
      return { mode: "local", deviceID: keys.deviceID, daemonPath }
    }
    return {
      mode: "local",
      deviceID: keys.deviceID,
      daemonPath,
      reason: `device service not running (${deviceServiceAbsence(stateDir, this.nowFn())}); local signing available`,
    }
  }

  async signEnvelope(payload: unknown, recipientID: string): Promise<Record<string, unknown>> {
    if (!nonEmptyString(recipientID)) throw new Error("signEnvelope requires a non-empty recipientID")
    const keys = await this.ensureKeys()
    const seq = keys.seq + 1
    const unsigned = {
      v: 1 as const,
      id: randomUUID(),
      jti: randomUUID(),
      from: keys.deviceID,
      to: recipientID,
      exp: this.nowFn() + this.ttlMs,
      seq,
      pub: keys.publicKey,
      payload,
    }
    const sig = edSign(null, Buffer.from(canonicalJson(unsigned), "utf8"), keys.privateKey).toString("base64url")
    await this.persistSeq(keys, seq)
    return { ...unsigned, sig }
  }

  async verifyEnvelope(env: Record<string, unknown>): Promise<{ valid: boolean; reason?: string }> {
    const fail = (reason: string): { valid: boolean; reason: string } => ({ valid: false, reason })
    if (!isRecord(env)) return fail("malformed")
    const { v, id, jti, from, to, exp, seq, pub, sig } = env
    if (
      v !== 1 ||
      !nonEmptyString(id) ||
      !nonEmptyString(jti) ||
      !nonEmptyString(from) ||
      !nonEmptyString(to) ||
      typeof exp !== "number" ||
      !Number.isFinite(exp) ||
      typeof seq !== "number" ||
      !Number.isInteger(seq) ||
      seq < 1 ||
      !nonEmptyString(sig) ||
      !("payload" in env) ||
      (pub !== undefined && !nonEmptyString(pub))
    ) {
      return fail("malformed")
    }
    const now = this.nowFn()
    this.pruneSeen(now)
    if (exp <= now) return fail("expired")

    // Load our own keys best-effort so self-addressed envelopes pin to our key.
    if (!this.loaded) {
      try {
        await this.ensureKeys()
      } catch {
        // No local identity: verification proceeds on peer pins / the envelope pub only.
      }
    }
    let expected: string | undefined
    let pinned = false
    if (this.loaded !== undefined && this.loaded.deviceID === from) {
      expected = this.loaded.publicKey
      pinned = true
    } else if (this.peers.has(from)) {
      expected = this.peers.get(from)
      pinned = true
    }
    if (pinned) {
      if (typeof pub === "string" && pub !== expected) return fail("sender_key_mismatch")
    } else {
      expected = typeof pub === "string" ? pub : undefined
    }
    if (expected === undefined) return fail("unknown_sender")

    const pubBytes = Buffer.from(expected, "base64url")
    if (pubBytes.length !== 32 || pubBytes.toString("base64url") !== expected) return fail("malformed")
    const sigBytes = Buffer.from(sig as string, "base64url")
    if (sigBytes.length !== 64) return fail("bad_signature")

    let message: string
    try {
      const unsigned: Record<string, unknown> = { ...env }
      delete unsigned["sig"]
      message = canonicalJson(unsigned)
    } catch {
      return fail("malformed")
    }
    let valid = false
    try {
      const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: expected }, format: "jwk" })
      valid = edVerify(null, Buffer.from(message, "utf8"), key, sigBytes)
    } catch {
      return fail("bad_signature")
    }
    if (!valid) return fail("bad_signature")
    if (this.seen.has(jti as string)) return fail("replay")
    this.seen.set(jti as string, exp as number)
    return { valid: true }
  }

  private pruneSeen(now: number): void {
    for (const [jti, exp] of this.seen) {
      if (exp <= now) this.seen.delete(jti)
    }
  }

  private async ensureKeys(): Promise<LoadedKeys> {
    if (this.loaded !== undefined) return this.loaded
    this.loading ??= this.loadOrCreate().then((keys) => {
      this.loaded = keys
      return keys
    }).finally(() => {
      this.loading = undefined
    })
    return this.loading
  }

  private async loadOrCreate(): Promise<LoadedKeys> {
    const dir = this.agentDirOpt ?? canonicalAgentDir()
    const path = relayKeysPath(dir)
    if (existsSync(path)) return this.parseStored(path)
    makeDir(dir)
    const pair = generateKeyPairSync("ed25519")
    const publicKey = rawPublicKeyB64Url(pair.privateKey)
    const stored: StoredRelayKeys = {
      v: 1,
      deviceID: this.deviceIDOverride ?? deviceIDFromPublicKey(publicKey),
      publicKey,
      privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
      seq: 0,
    }
    await writeSecretFile(path, `${JSON.stringify(stored, null, 2)}\n`, platformSecure)
    return { deviceID: stored.deviceID, publicKey, privateKey: pair.privateKey, seq: 0, stored, path }
  }

  private parseStored(path: string): LoadedKeys {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(path, "utf8")) as unknown
    } catch {
      throw new Error("relay keys file unreadable")
    }
    if (!isRecord(raw) || raw["v"] !== 1 || !nonEmptyString(raw["deviceID"]) || !nonEmptyString(raw["publicKey"]) || !nonEmptyString(raw["privateKey"]) || typeof raw["seq"] !== "number" || !Number.isInteger(raw["seq"]) || (raw["seq"] as number) < 0) {
      throw new Error("relay keys file invalid")
    }
    let privateKey: KeyObject
    try {
      privateKey = createPrivateKey({
        key: Buffer.from(raw["privateKey"] as string, "base64url"),
        format: "der",
        type: "pkcs8",
      })
    } catch {
      throw new Error("relay keys file invalid")
    }
    if (rawPublicKeyB64Url(privateKey) !== raw["publicKey"]) {
      throw new Error("relay keys file invalid: public key does not match private key")
    }
    const stored: StoredRelayKeys = {
      v: 1,
      deviceID: raw["deviceID"] as string,
      publicKey: raw["publicKey"] as string,
      privateKey: raw["privateKey"] as string,
      seq: raw["seq"] as number,
    }
    return { deviceID: stored.deviceID, publicKey: stored.publicKey, privateKey, seq: stored.seq, stored, path }
  }

  private async persistSeq(keys: LoadedKeys, seq: number): Promise<void> {
    const stored: StoredRelayKeys = { ...keys.stored, seq }
    await writeSecretFile(keys.path, `${JSON.stringify(stored, null, 2)}\n`, platformSecure)
    keys.stored = stored
    keys.seq = seq
  }
}

export interface DeviceRelayProtocolDeps extends DeviceRelayOptions {
  relay?: DeviceRelayPort
}

export function createDeviceRelayProtocolFeature(
  deps: string | DeviceRelayProtocolDeps = {},
): MicroFeature {
  const opts: DeviceRelayProtocolDeps = typeof deps === "string" ? { agentDir: deps } : deps
  return defineFeature({
    name: "device-relay-protocol",
    apiVersion: 1,
    provides: ["device-relay-protocol"],
    claims: { tools: ["device_relay_status"] },
    init(ctx) {
      const relay: DeviceRelayPort =
        opts.relay ??
        new DeviceRelay({
          agentDir: opts.agentDir ?? opts.dir ?? ctx.paths.agentDir,
          deviceID: opts.deviceID,
          stateDir: opts.stateDir,
          now: opts.now,
          peers: opts.peers,
          ttlMs: opts.ttlMs,
        })
      ctx.services.set("device-relay", relay)
      const tool: V1ToolDefinition = {
        description:
          "Report device relay status: local mode, this device ID, and the local device-service daemon path (reason names daemon absence when the daemon is not running). Read-only.",
        args: { type: "object", properties: {} },
        execute: async () => relay.status(),
      }
      return { tools: { device_relay_status: tool } }
    },
  })
}
