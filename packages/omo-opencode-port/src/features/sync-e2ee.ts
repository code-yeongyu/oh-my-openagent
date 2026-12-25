// Two-instance encrypted sync over a local file transport (port).
//
// Core primitives used (memory-core public exports):
//   - device keys: generateDeviceKeyMaterial / createDeviceKeyring from
//     "@oh-my-opencode/memory-core/keyring" (Ed25519 signing + X25519 sealing;
//     PKCS#8 material persisted by this port under <agentDir>/sync-keys.json
//     mode 0600, since core exposes no file custody here);
//   - HPKE unwrap: DeviceKeyring.unseal (async engine) and the same core
//     openHpkeSealedBox it calls (sync CLI path): RFC 9180 base mode,
//     DHKEM(X25519, HKDF-SHA256) + HKDF-SHA256 + AES-256-GCM, info
//     "omo-sync/v1/wrap\0", AAD = canonical {account, epoch, id} with
//     account := spaceId, epoch := 1, id := recipient deviceID;
//   - sender signature: DeviceKeyring.sign "object-digest" over sha256(raw);
//   - repo access: GitMemoryRepo.show / lsTree and runMemoryTool writes.
// Port crypto (node:crypto; core exports no public seal/space-key helper):
//   - HPKE seal sender half mirroring core's recovery/hpke-seal construction,
//     so core unseal opens every wrap this port seals;
//   - per-space random 32-byte key (sync-space.json, 0600) wrapped per
//     enrolled device; AES-256-GCM payload encryption; sha256 integrity.
//     Core's genesis/epoch envelope and server sync engine are NOT used.
// Enrollment is out-of-band: a peer's sync-device-pubkey.json copied into
// <agentDir>/sync-enrolled/ stands in for the approve ceremony extension.
// Transport is a plain local directory (manifest + blobs/); no network.

import { spawnSync } from "node:child_process"
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as edSign,
  verify as edVerify,
} from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { GitMemoryRepo, parseMemoryFile, runMemoryTool } from "@oh-my-opencode/memory-core"
import {
  createDeviceKeyring,
  generateDeviceKeyMaterial,
  openHpkeSealedBox,
  type DeviceKeyring,
} from "@oh-my-opencode/memory-core/keyring"

export class SyncE2eeError extends Error {
  override readonly name = "SyncE2eeError"
}

export interface DevicePubkey {
  deviceID: string
  signing: string
  sealing: string
}

export interface StoredDeviceKeys extends DevicePubkey {
  signingPrivatePkcs8: string
  sealingPrivatePkcs8: string
}

export interface SyncE2eeStatus {
  lastSyncAt: string
  direction: "push" | "pull"
  path: string
  sha256: string
}

export interface E2eePushResult {
  spaceId: string
  path: string
  sha256: string
  blobRel: string
  recipients: string[]
}

export interface E2eePullResult {
  spaceId: string
  path: string
  sha256: string
  senderID: string
}

interface WrapEntry {
  deviceID: string
  sealing: string
  wrap: string
}

interface Manifest {
  version: 1
  spaceId: string
  epoch: 1
  createdAt: string
  path: string
  sha256: string
  blob: string
  sender: { deviceID: string; signing: string }
  signature: string
  wraps: WrapEntry[]
}

interface BlobFile {
  version: 1
  spaceId: string
  path: string
  sha256: string
  iv: string
  ciphertext: string
  tag: string
}

interface Payload {
  version: 1
  path: string
  description: string
  body: string
  raw: string
}

type LockFn = <T>(domain: string, operation: () => Promise<T>) => Promise<T>
type MemoryAuthor = { agentId: string; authorName: string; authorEmail: string }

const WRAP_INFO = Buffer.concat([Buffer.from("omo-sync/v1/wrap", "ascii"), Buffer.from([0])])
const DIGEST_TAG = Buffer.from("omo-sync/v1/object-digest", "ascii")
const EPOCH = 1
const AUTHOR_NAME = "omo-opencode-port"
const AUTHOR_EMAIL = "port@omo.local"

function sha256Bytes(data: string | Uint8Array): Buffer {
  return createHash("sha256").update(data).digest()
}

function sha256Hex(data: string | Uint8Array): string {
  return sha256Bytes(data).toString("hex")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isB64url32(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value) && Buffer.from(value, "base64url").length === 32
}

function writeJsonAtomic(path: string, value: unknown, mode: number): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmpPath = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode })
    renameSync(tmpPath, path)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

function readJson(path: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown
  } catch {
    throw new SyncE2eeError(`${what} unreadable`)
  }
}

function parsePubkey(raw: unknown, what: string): DevicePubkey {
  if (!isRecord(raw)) throw new SyncE2eeError(`${what} unreadable`)
  const deviceID = raw["deviceID"]
  const signing = raw["signing"]
  const sealing = raw["sealing"]
  if (typeof deviceID !== "string" || deviceID === "" || typeof signing !== "string" || typeof sealing !== "string") {
    throw new SyncE2eeError(`${what} unreadable`)
  }
  if (!isB64url32(signing) || !isB64url32(sealing)) {
    throw new SyncE2eeError(`${what} has invalid public keys`)
  }
  return { deviceID, signing, sealing }
}

export function deviceKeysPath(agentDir: string): string {
  return join(agentDir, "sync-keys.json")
}

export function devicePubkeyPath(agentDir: string): string {
  return join(agentDir, "sync-device-pubkey.json")
}

function parseStoredKeys(raw: unknown): StoredDeviceKeys {
  const pub = parsePubkey(raw, "sync keys")
  if (!isRecord(raw)) throw new SyncE2eeError("sync keys unreadable")
  const signingPrivatePkcs8 = raw["signingPrivatePkcs8"]
  const sealingPrivatePkcs8 = raw["sealingPrivatePkcs8"]
  if (typeof signingPrivatePkcs8 !== "string" || signingPrivatePkcs8 === "" || typeof sealingPrivatePkcs8 !== "string" || sealingPrivatePkcs8 === "") {
    throw new SyncE2eeError("sync keys unreadable")
  }
  return { ...pub, signingPrivatePkcs8, sealingPrivatePkcs8 }
}

/** Loads this device's core key material, generating it (core primitive) on first use. */
export function ensureDeviceKeys(agentDir: string, deviceID?: string): StoredDeviceKeys {
  const path = deviceKeysPath(agentDir)
  if (existsSync(path)) {
    const stored = parseStoredKeys(readJson(path, "sync keys"))
    // Validate through the core keyring builder so bad material fails here.
    createDeviceKeyring(stored.deviceID, {
      signingPrivatePkcs8: stored.signingPrivatePkcs8,
      sealingPrivatePkcs8: stored.sealingPrivatePkcs8,
    })
    if (deviceID !== undefined && deviceID !== stored.deviceID) {
      throw new SyncE2eeError(`deviceID mismatch: sync keys belong to ${stored.deviceID}`)
    }
    return stored
  }
  const material = generateDeviceKeyMaterial()
  const stored: StoredDeviceKeys = {
    deviceID: deviceID ?? randomUUID(),
    signing: material.publicKeys.signing,
    sealing: material.publicKeys.sealing,
    signingPrivatePkcs8: material.signingPrivatePkcs8,
    sealingPrivatePkcs8: material.sealingPrivatePkcs8,
  }
  writeJsonAtomic(path, stored, 0o600)
  writeJsonAtomic(devicePubkeyPath(agentDir), { deviceID: stored.deviceID, signing: stored.signing, sealing: stored.sealing }, 0o644)
  return stored
}

export function enrollPeer(agentDir: string, peerPubkeyPath: string): DevicePubkey {
  const peer = parsePubkey(readJson(peerPubkeyPath, "peer pubkey"), "peer pubkey")
  const dest = join(agentDir, "sync-enrolled", `${peer.deviceID}.json`)
  writeJsonAtomic(dest, peer, 0o644)
  return peer
}

function enrolledPeers(agentDir: string, self: DevicePubkey): DevicePubkey[] {
  const peers: DevicePubkey[] = [self]
  const dir = join(agentDir, "sync-enrolled")
  if (!existsSync(dir)) return peers
  const seen = new Set([self.deviceID])
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json")).sort()) {
    const peer = parsePubkey(readJson(join(dir, name), "enrolled peer"), "enrolled peer")
    if (!seen.has(peer.deviceID)) {
      seen.add(peer.deviceID)
      peers.push(peer)
    }
  }
  return peers
}

interface SpaceKeyRecord {
  spaceId: string
  epoch: 1
  key: string
}

function loadOrCreateSpaceKey(agentDir: string, spaceId?: string): { spaceId: string; key: Buffer } {
  const path = join(agentDir, "sync-space.json")
  if (existsSync(path)) {
    const raw = readJson(path, "space key record")
    if (!isRecord(raw)) throw new SyncE2eeError("space key record unreadable")
    const storedSpaceId = raw["spaceId"]
    const key = raw["key"]
    if (typeof storedSpaceId !== "string" || storedSpaceId === "" || typeof key !== "string" || !isB64url32(key)) {
      throw new SyncE2eeError("space key record unreadable")
    }
    if (spaceId !== undefined && spaceId !== storedSpaceId) {
      throw new SyncE2eeError("spaceId mismatch with stored space key")
    }
    return { spaceId: storedSpaceId, key: Buffer.from(key, "base64url") }
  }
  const created: SpaceKeyRecord = { spaceId: spaceId ?? randomUUID(), epoch: EPOCH, key: randomBytes(32).toString("base64url") }
  writeJsonAtomic(path, created, 0o600)
  return { spaceId: created.spaceId, key: Buffer.from(created.key, "base64url") }
}

function wrapAad(spaceId: string, recipientDeviceID: string): Buffer {
  // Canonical key order (account, epoch, id) to match core canonicalizeJson.
  return Buffer.from(
    `{"account":${JSON.stringify(spaceId)},"epoch":${EPOCH},"id":${JSON.stringify(recipientDeviceID)}}`,
    "utf8",
  )
}

// Port HPKE seal: sender half of core's section 8.1 wrap (see header).
const KEM_SUITE = Buffer.concat([Buffer.from("KEM"), Buffer.from([0x00, 0x20])])
const HPKE_SUITE = Buffer.concat([Buffer.from("HPKE"), Buffer.from([0x00, 0x20, 0x00, 0x01, 0x00, 0x02])])

function labeledExtract(suite: Buffer, label: string, ikm: Uint8Array, salt: Uint8Array = Buffer.alloc(0)): Buffer {
  const key = salt.length === 0 ? Buffer.alloc(32) : Buffer.from(salt)
  return createHmac("sha256", key).update(Buffer.concat([Buffer.from("HPKE-v1"), suite, Buffer.from(label), Buffer.from(ikm)])).digest()
}

function labeledExpand(suite: Buffer, label: string, prk: Buffer, info: Uint8Array, length: number): Buffer {
  const lengthBytes = Buffer.alloc(2)
  lengthBytes.writeUInt16BE(length)
  return createHmac("sha256", prk)
    .update(Buffer.concat([lengthBytes, Buffer.from("HPKE-v1"), suite, Buffer.from(label), Buffer.from(info), Buffer.from([1])]))
    .digest()
    .subarray(0, length)
}

export function sealSpaceKeyToDevice(recipientSealingB64: string, spaceKey: Uint8Array, spaceId: string, recipientDeviceID: string): string {
  const recipientRaw = Buffer.from(recipientSealingB64, "base64url")
  if (recipientRaw.length !== 32) throw new SyncE2eeError("seal refused: recipient sealing key must be 32 bytes")
  const ephemeral = generateKeyPairSync("x25519")
  const enc = Buffer.from(ephemeral.publicKey.export({ format: "jwk" }).x ?? "", "base64url")
  const recipient = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: recipientSealingB64 }, format: "jwk" })
  const dh = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient })
  if (dh.every((byte) => byte === 0)) throw new SyncE2eeError("seal refused: all-zero X25519 shared secret")
  const sharedSecret = labeledExpand(KEM_SUITE, "shared_secret", labeledExtract(KEM_SUITE, "eae_prk", dh), Buffer.concat([enc, recipientRaw]), 32)
  const context = Buffer.concat([
    Buffer.from([0]),
    labeledExtract(HPKE_SUITE, "psk_id_hash", Buffer.alloc(0)),
    labeledExtract(HPKE_SUITE, "info_hash", WRAP_INFO),
  ])
  const secret = labeledExtract(HPKE_SUITE, "secret", Buffer.alloc(0), sharedSecret)
  const cipher = createCipheriv("aes-256-gcm", labeledExpand(HPKE_SUITE, "key", secret, context, 32), labeledExpand(HPKE_SUITE, "base_nonce", secret, context, 12))
  cipher.setAAD(wrapAad(spaceId, recipientDeviceID))
  const sealed = Buffer.concat([enc, cipher.update(spaceKey), cipher.final(), cipher.getAuthTag()])
  return sealed.toString("base64url")
}

function keyringFor(stored: StoredDeviceKeys): DeviceKeyring {
  return createDeviceKeyring(stored.deviceID, {
    signingPrivatePkcs8: stored.signingPrivatePkcs8,
    sealingPrivatePkcs8: stored.sealingPrivatePkcs8,
  })
}

/** Sync unwrap via core openHpkeSealedBox (the function core DeviceKeyring.unseal calls). */
export function openSpaceKeyWrapSync(stored: StoredDeviceKeys, wrapB64: string, spaceId: string): Buffer {
  const privateKey = createPrivateKey({ key: Buffer.from(stored.sealingPrivatePkcs8, "base64url"), format: "der", type: "pkcs8" })
  const jwk = privateKey.export({ format: "jwk" })
  const privateRaw = Buffer.from(jwk.d ?? "", "base64url")
  const publicRaw = Buffer.from(stored.sealing, "base64url")
  return Buffer.from(openHpkeSealedBox(privateRaw, publicRaw, Buffer.from(wrapB64, "base64url"), WRAP_INFO, wrapAad(spaceId, stored.deviceID)))
}

function payloadAad(spaceId: string, path: string, sha256: string): Buffer {
  return Buffer.from(`omo-port-sync-e2ee/v1\0${spaceId}\0${path}\0${sha256}`, "utf8")
}

function describeMemory(raw: string): { description: string; body: string } {
  try {
    const parsed = parseMemoryFile(raw)
    return { description: parsed.frontmatter.description, body: parsed.body }
  } catch {
    const body = raw.startsWith("---\n") ? raw.slice(raw.indexOf("\n---", 3) + 4).replace(/^\r?\n/, "") : raw
    const first = raw.split(/\r?\n/).find((entry) => entry.trim() !== "") ?? "memory note"
    return { description: first.replace(/^description:\s*/, "").trim() || "memory note", body }
  }
}

function buildTransport(args: {
  spaceId: string
  spaceKey: Buffer
  path: string
  raw: string
  description: string
  body: string
  sender: StoredDeviceKeys
  signatureB64: string
  recipients: DevicePubkey[]
}): { blob: BlobFile; manifest: Manifest } {
  const sha256 = sha256Hex(args.raw)
  const payloadBytes = Buffer.from(JSON.stringify({ version: 1, path: args.path, description: args.description, body: args.body, raw: args.raw }), "utf8")
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", args.spaceKey, iv)
  cipher.setAAD(payloadAad(args.spaceId, args.path, sha256))
  const ciphertext = Buffer.concat([cipher.update(payloadBytes), cipher.final()])
  const blob: BlobFile = {
    version: 1,
    spaceId: args.spaceId,
    path: args.path,
    sha256,
    iv: iv.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
  }
  const manifest: Manifest = {
    version: 1,
    spaceId: args.spaceId,
    epoch: EPOCH,
    createdAt: new Date().toISOString(),
    path: args.path,
    sha256,
    blob: `blobs/${randomUUID()}.enc.json`,
    sender: { deviceID: args.sender.deviceID, signing: args.sender.signing },
    signature: args.signatureB64,
    wraps: args.recipients.map((peer) => ({
      deviceID: peer.deviceID,
      sealing: peer.sealing,
      wrap: sealSpaceKeyToDevice(peer.sealing, args.spaceKey, args.spaceId, peer.deviceID),
    })),
  }
  return { blob, manifest }
}

function writeTransport(transportDir: string, blob: BlobFile, manifest: Manifest): void {
  writeJsonAtomic(join(transportDir, manifest.blob), blob, 0o644)
  writeJsonAtomic(join(transportDir, "manifest.json"), manifest, 0o644)
}

function parseManifest(raw: unknown): Manifest {
  if (!isRecord(raw)) throw new SyncE2eeError("transport manifest unreadable")
  const wrapsRaw = raw["wraps"]
  const sender = raw["sender"]
  if (
    raw["version"] !== 1 || raw["epoch"] !== EPOCH || typeof raw["spaceId"] !== "string" || raw["spaceId"] === "" ||
    typeof raw["path"] !== "string" || typeof raw["sha256"] !== "string" || !/^[0-9a-f]{64}$/.test(raw["sha256"]) ||
    typeof raw["blob"] !== "string" || raw["blob"] === "" || typeof raw["signature"] !== "string" || !isRecord(sender) ||
    typeof sender["deviceID"] !== "string" || typeof sender["signing"] !== "string" || !isB64url32(sender["signing"]) ||
    !Array.isArray(wrapsRaw) || wrapsRaw.length === 0
  ) {
    throw new SyncE2eeError("transport manifest unreadable")
  }
  const wraps: WrapEntry[] = wrapsRaw.map((entry) => {
    if (!isRecord(entry) || typeof entry["deviceID"] !== "string" || typeof entry["sealing"] !== "string" || typeof entry["wrap"] !== "string") {
      throw new SyncE2eeError("transport manifest unreadable")
    }
    return { deviceID: entry["deviceID"], sealing: entry["sealing"], wrap: entry["wrap"] }
  })
  return {
    version: 1, spaceId: raw["spaceId"], epoch: EPOCH, createdAt: typeof raw["createdAt"] === "string" ? raw["createdAt"] : "",
    path: raw["path"], sha256: raw["sha256"], blob: raw["blob"],
    sender: { deviceID: sender["deviceID"], signing: sender["signing"] }, signature: raw["signature"], wraps,
  }
}

function parseBlob(raw: unknown): BlobFile {
  if (!isRecord(raw)) throw new SyncE2eeError("transport blob unreadable")
  if (
    raw["version"] !== 1 || typeof raw["spaceId"] !== "string" || typeof raw["path"] !== "string" ||
    typeof raw["sha256"] !== "string" || typeof raw["iv"] !== "string" || typeof raw["ciphertext"] !== "string" || typeof raw["tag"] !== "string"
  ) {
    throw new SyncE2eeError("transport blob unreadable")
  }
  return {
    version: 1, spaceId: raw["spaceId"], path: raw["path"], sha256: raw["sha256"],
    iv: raw["iv"], ciphertext: raw["ciphertext"], tag: raw["tag"],
  }
}

function readTransport(transportDir: string): { manifest: Manifest; blob: BlobFile } {
  const manifest = parseManifest(readJson(join(transportDir, "manifest.json"), "transport manifest"))
  const blob = parseBlob(readJson(join(transportDir, manifest.blob), "transport blob"))
  if (blob.spaceId !== manifest.spaceId || blob.path !== manifest.path || blob.sha256 !== manifest.sha256) {
    throw new SyncE2eeError("pull refused: transport blob does not match manifest (tampered transport)")
  }
  return { manifest, blob }
}

function findWrap(manifest: Manifest, deviceID: string): WrapEntry {
  const entry = manifest.wraps.find((wrap) => wrap.deviceID === deviceID)
  if (!entry) throw new SyncE2eeError(`pull refused: no space-key wrap for device ${deviceID}; device not enrolled`)
  return entry
}

function decryptAndVerify(args: { manifest: Manifest; blob: BlobFile; spaceKey: Buffer }): Payload {
  const { manifest, blob } = args
  let plaintext: Buffer
  try {
    const decipher = createDecipheriv("aes-256-gcm", args.spaceKey, Buffer.from(blob.iv, "base64url"))
    decipher.setAAD(payloadAad(manifest.spaceId, manifest.path, manifest.sha256))
    decipher.setAuthTag(Buffer.from(blob.tag, "base64url"))
    plaintext = Buffer.concat([decipher.update(Buffer.from(blob.ciphertext, "base64url")), decipher.final()])
  } catch {
    throw new SyncE2eeError("pull refused: payload decryption failed (wrong space key or tampered blob)")
  }
  let payload: Payload
  try {
    const parsed = JSON.parse(plaintext.toString("utf8")) as unknown
    if (!isRecord(parsed) || parsed["version"] !== 1 || typeof parsed["path"] !== "string" || typeof parsed["description"] !== "string" || typeof parsed["body"] !== "string" || typeof parsed["raw"] !== "string") {
      throw new Error("bad payload")
    }
    payload = { version: 1, path: parsed["path"], description: parsed["description"], body: parsed["body"], raw: parsed["raw"] }
  } catch {
    throw new SyncE2eeError("pull refused: payload unreadable after decryption (tampered transport)")
  }
  if (payload.path !== manifest.path) throw new SyncE2eeError("pull refused: payload path mismatch (tampered transport)")
  if (sha256Hex(payload.raw) !== manifest.sha256) {
    throw new SyncE2eeError("pull refused: payload sha256 mismatch (tampered transport)")
  }
  const digestMsg = Buffer.concat([DIGEST_TAG, Buffer.from([0]), sha256Bytes(payload.raw)])
  let signatureOk = false
  try {
    const senderPub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: manifest.sender.signing }, format: "jwk" })
    signatureOk = edVerify(null, digestMsg, senderPub, Buffer.from(manifest.signature, "base64url"))
  } catch {
    signatureOk = false
  }
  if (!signatureOk) throw new SyncE2eeError("pull refused: sender signature verification failed (tampered transport)")
  return payload
}

function recordStatus(agentDir: string, direction: "push" | "pull", path: string, sha256: string): void {
  const status: SyncE2eeStatus = { lastSyncAt: new Date().toISOString(), direction, path, sha256 }
  writeJsonAtomic(join(agentDir, "sync-e2ee-status.json"), status, 0o644)
}

export function readE2eeStatus(agentDir: string): SyncE2eeStatus | null {
  const path = join(agentDir, "sync-e2ee-status.json")
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown
    if (!isRecord(raw)) return null
    const { lastSyncAt, direction, path: notePath, sha256 } = raw
    if (typeof lastSyncAt !== "string" || (direction !== "push" && direction !== "pull") || typeof notePath !== "string" || typeof sha256 !== "string") return null
    return { lastSyncAt, direction, path: notePath, sha256 }
  } catch {
    return null
  }
}

export interface PushOptions {
  agentDir: string
  transportDir: string
  deviceID?: string
  spaceId?: string
  repo: InstanceType<typeof GitMemoryRepo>
  path: string
}

export async function pushNote(options: PushOptions): Promise<E2eePushResult> {
  const stored = ensureDeviceKeys(options.agentDir, options.deviceID)
  const space = loadOrCreateSpaceKey(options.agentDir, options.spaceId)
  const recipients = enrolledPeers(options.agentDir, stored)
  let raw: string
  try {
    raw = await options.repo.show("HEAD", options.path)
  } catch {
    throw new SyncE2eeError(`push refused: note ${options.path} not readable at HEAD`)
  }
  const { description, body } = describeMemory(raw)
  const signature = await keyringFor(stored).sign({ purpose: "object-digest", digest: sha256Bytes(raw) })
  const { blob, manifest } = buildTransport({
    spaceId: space.spaceId, spaceKey: space.key, path: options.path, raw, description, body,
    sender: stored, signatureB64: Buffer.from(signature).toString("base64url"), recipients,
  })
  writeTransport(options.transportDir, blob, manifest)
  recordStatus(options.agentDir, "push", options.path, manifest.sha256)
  return { spaceId: space.spaceId, path: options.path, sha256: manifest.sha256, blobRel: manifest.blob, recipients: recipients.map((peer) => peer.deviceID) }
}

export interface PullOptions {
  agentDir: string
  transportDir: string
  deviceID?: string
  repo: InstanceType<typeof GitMemoryRepo>
  lock: LockFn
  author: MemoryAuthor
}

export async function pullNote(options: PullOptions): Promise<E2eePullResult> {
  const stored = ensureDeviceKeys(options.agentDir, options.deviceID)
  const { manifest, blob } = readTransport(options.transportDir)
  const wrap = findWrap(manifest, stored.deviceID)
  let spaceKey: Buffer
  try {
    const opened = await keyringFor(stored).unseal(Buffer.from(wrap.wrap, "base64url"), {
      account: manifest.spaceId, epoch: manifest.epoch, id: stored.deviceID,
    })
    spaceKey = Buffer.from(opened)
  } catch {
    throw new SyncE2eeError("pull refused: space-key unwrap failed (wrong device key or tampered wrap)")
  }
  if (spaceKey.length !== 32) throw new SyncE2eeError("pull refused: unwrapped space key has wrong length")
  // Decrypt and verify everything before touching the destination repo.
  const payload = decryptAndVerify({ manifest, blob, spaceKey })
  const existing = await options.repo.lsTree("HEAD").catch(() => [] as string[])
  if (existing.includes(payload.path)) {
    await runMemoryTool({
      repo: options.repo, lock: options.lock,
      params: { command: "delete", reason: "e2ee sync pull replace", author: options.author, file_path: payload.path },
    })
  }
  await runMemoryTool({
    repo: options.repo, lock: options.lock,
    params: {
      command: "create", reason: "e2ee sync pull", author: options.author,
      file_path: payload.path, description: payload.description, file_text: payload.body,
    },
  })
  recordStatus(options.agentDir, "pull", payload.path, manifest.sha256)
  return { spaceId: manifest.spaceId, path: payload.path, sha256: manifest.sha256, senderID: manifest.sender.deviceID }
}

// Sync CLI boundary: runCli is synchronous, so git show / commit go through
// spawnSync git; crypto, transport and verification are shared with the
// async engine above (signature bytes are identical to core sign output).

export interface SyncCliPushOptions {
  agentDir: string
  transportDir: string
  repoDir: string
  deviceID?: string
  spaceId?: string
  path: string
}

export interface SyncCliPullOptions {
  agentDir: string
  transportDir: string
  repoDir: string
  deviceID?: string
  authorName?: string
  authorEmail?: string
}

function gitSync(repoDir: string, args: readonly string[]): { status: number; stdout: string } {
  const result = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
  return { status: result.status ?? 1, stdout: result.stdout ?? "" }
}

function signDigestSync(stored: StoredDeviceKeys, digest: Uint8Array): string {
  const privateKey = createPrivateKey({ key: Buffer.from(stored.signingPrivatePkcs8, "base64url"), format: "der", type: "pkcs8" })
  const message = Buffer.concat([DIGEST_TAG, Buffer.from([0]), Buffer.from(digest)])
  return edSign(null, message, privateKey).toString("base64url")
}

export function pushNoteSync(options: SyncCliPushOptions): E2eePushResult {
  const stored = ensureDeviceKeys(options.agentDir, options.deviceID)
  const space = loadOrCreateSpaceKey(options.agentDir, options.spaceId)
  const recipients = enrolledPeers(options.agentDir, stored)
  const shown = gitSync(options.repoDir, ["show", `HEAD:${options.path}`])
  if (shown.status !== 0) throw new SyncE2eeError(`push refused: note ${options.path} not readable at HEAD`)
  const raw = shown.stdout
  const { description, body } = describeMemory(raw)
  const { blob, manifest } = buildTransport({
    spaceId: space.spaceId, spaceKey: space.key, path: options.path, raw, description, body,
    sender: stored, signatureB64: signDigestSync(stored, sha256Bytes(raw)), recipients,
  })
  writeTransport(options.transportDir, blob, manifest)
  recordStatus(options.agentDir, "push", options.path, manifest.sha256)
  return { spaceId: space.spaceId, path: options.path, sha256: manifest.sha256, blobRel: manifest.blob, recipients: recipients.map((peer) => peer.deviceID) }
}

export function pullNoteSync(options: SyncCliPullOptions): E2eePullResult {
  const stored = ensureDeviceKeys(options.agentDir, options.deviceID)
  const { manifest, blob } = readTransport(options.transportDir)
  const wrap = findWrap(manifest, stored.deviceID)
  let spaceKey: Buffer
  try {
    spaceKey = openSpaceKeyWrapSync(stored, wrap.wrap, manifest.spaceId)
  } catch {
    throw new SyncE2eeError("pull refused: space-key unwrap failed (wrong device key or tampered wrap)")
  }
  if (spaceKey.length !== 32) throw new SyncE2eeError("pull refused: unwrapped space key has wrong length")
  // Decrypt and verify everything before touching the destination repo.
  const payload = decryptAndVerify({ manifest, blob, spaceKey })
  const destPath = join(options.repoDir, payload.path)
  mkdirSync(dirname(destPath), { recursive: true })
  writeFileSync(destPath, payload.raw, "utf8")
  const added = gitSync(options.repoDir, ["add", "--", payload.path])
  if (added.status !== 0) throw new SyncE2eeError("pull refused: could not stage synced note")
  const staged = gitSync(options.repoDir, ["diff", "--cached", "--quiet"])
  if (staged.status === 1) {
    const committed = gitSync(options.repoDir, [
      "-c", `user.name=${options.authorName ?? AUTHOR_NAME}`, "-c", `user.email=${options.authorEmail ?? AUTHOR_EMAIL}`,
      "commit", "--quiet", "-m", `omo-port sync pull ${payload.path}`,
    ])
    if (committed.status !== 0) throw new SyncE2eeError("pull refused: could not commit synced note")
  }
  recordStatus(options.agentDir, "pull", payload.path, manifest.sha256)
  return { spaceId: manifest.spaceId, path: payload.path, sha256: manifest.sha256, senderID: manifest.sender.deviceID }
}
