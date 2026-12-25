// given / when / then
// Real two-instance E2EE round-trip over a local file transport: instances A
// and B have separate agentDirs and separate core device keys. A writes a
// note with the real GitMemoryRepo + runMemoryTool, encrypts it under a
// per-space key wrapped per enrolled device (core HPKE unseal on B), and B
// decrypts, verifies sha256 + sender signature, and writes via runMemoryTool.
// Enrollment stand-in: copying B's sync-device-pubkey.json into A's
// sync-enrolled/ dir models out-of-band delivery of B's public key during
// an "approve" ceremony extension; no ceremony transfer is claimed here.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  GitMemoryRepo,
  createLockRecord,
  memoryWriterLockPath,
  runMemoryTool,
  withLock,
} from "@oh-my-opencode/memory-core"
import { runCli, type CliDeps } from "../src/cli/main.ts"
import {
  SyncE2eeError,
  deviceKeysPath,
  devicePubkeyPath,
  ensureDeviceKeys,
  openSpaceKeyWrapSync,
  pullNote,
  pushNote,
  readE2eeStatus,
  type DevicePubkey,
} from "../src/features/sync-e2ee.ts"

const NOTE_PATH = "notes/e2ee-note.md"
const MARKER = "e2ee sync marker-9c41"
const TTY_REFUSAL = "TTY required; phrase ceremonies never run in tools"

interface Instance {
  homeDir: string
  agentDir: string
  repoDir: string
  locksDir: string
  deviceID: string
  repo: GitMemoryRepo
  author: { agentId: string; authorName: string; authorEmail: string }
  lock: <T>(domain: string, operation: () => Promise<T>) => Promise<T>
}

function makeInstance(root: string, name: string, deviceID: string, agentId: string): Instance {
  const homeDir = join(root, name)
  const agentDir = join(homeDir, ".omo", "agent")
  const repoDir = join(homeDir, "memory-repo")
  const locksDir = join(homeDir, "memory-locks")
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(locksDir, { recursive: true })
  const repo = new GitMemoryRepo({ dir: repoDir, agentId })
  const lock = async <T>(domain: string, operation: () => Promise<T>): Promise<T> => {
    if (domain !== "memory-write") throw new Error(`unsupported lock domain '${domain}'`)
    const record = await createLockRecord(`e2ee test (${name})`)
    return withLock(memoryWriterLockPath(locksDir), record, operation, { waitTimeoutMs: 5_000 })
  }
  return { homeDir, agentDir, repoDir, locksDir, deviceID, repo, author: { agentId, authorName: "omo-opencode-port", authorEmail: "port@omo.local" }, lock }
}

async function initRepo(instance: Instance): Promise<void> {
  if (!existsSync(join(instance.repoDir, ".git"))) {
    await instance.repo.init({ authorName: "omo-opencode-port" })
  }
}

async function writeNoteA(instanceA: Instance): Promise<void> {
  await runMemoryTool({
    repo: instanceA.repo,
    lock: instanceA.lock,
    params: {
      command: "create",
      reason: "e2ee round-trip",
      author: instanceA.author,
      file_path: NOTE_PATH,
      description: MARKER,
      file_text: `${MARKER}\n`,
    },
  })
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

describe("sync e2ee: two-instance encrypted round-trip (local file transport)", () => {
  let root = ""
  let transportDir = ""
  let a: Instance
  let b: Instance
  let c: Instance

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omo-port-e2ee-"))
    transportDir = join(root, "transport")
    a = makeInstance(root, "home-a", "device-a", "agent-a")
    b = makeInstance(root, "home-b", "device-b", "agent-b")
    c = makeInstance(root, "home-c", "device-c", "agent-c")
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  // given A and B with separate core device keys and B enrolled on A (stand-in copy)
  async function givenEnrolledPair(): Promise<{ pubA: DevicePubkey; pubB: DevicePubkey }> {
    const pubA = ensureDeviceKeys(a.agentDir, a.deviceID)
    const pubB = ensureDeviceKeys(b.agentDir, b.deviceID)
    // Out-of-band enrollment stand-in: B's public key file copied into A's
    // sync dir, as an approve-ceremony extension would deliver it.
    mkdirSync(join(a.agentDir, "sync-enrolled"), { recursive: true })
    copyFileSync(devicePubkeyPath(b.agentDir), join(a.agentDir, "sync-enrolled", `${b.deviceID}.json`))
    await initRepo(a)
    await initRepo(b)
    await writeNoteA(a)
    return { pubA, pubB }
  }

  test("#given A writes a note and enrolls B #when A pushes (encrypted) and B pulls #then B repo contains the note, transport carries no plaintext, and keys are 0600", async () => {
    // given
    const { pubA } = await givenEnrolledPair()
    expect(statSync(deviceKeysPath(a.agentDir)).mode & 0o777).toBe(0o600)
    expect(statSync(deviceKeysPath(b.agentDir)).mode & 0o777).toBe(0o600)
    expect(existsSync(devicePubkeyPath(b.agentDir))).toBe(true)
    const rawA = await a.repo.show("HEAD", NOTE_PATH)
    expect(rawA).toContain(MARKER)

    // when A pushes: encrypts payload, wraps space key for A and B, writes transport
    const pushed = await pushNote({ agentDir: a.agentDir, transportDir, deviceID: a.deviceID, repo: a.repo, path: NOTE_PATH })
    expect(pushed.path).toBe(NOTE_PATH)
    expect(pushed.sha256).toBe(sha256Hex(rawA))
    expect(pushed.recipients).toEqual(["device-a", "device-b"])

    const manifestPath = join(transportDir, "manifest.json")
    expect(existsSync(manifestPath)).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      sha256: string; blob: string; wraps: Array<{ deviceID: string }>; sender: { deviceID: string; signing: string }
    }
    expect(manifest.sha256).toBe(sha256Hex(rawA))
    expect(manifest.wraps.map((wrap) => wrap.deviceID).sort()).toEqual(["device-a", "device-b"])
    expect(manifest.sender.deviceID).toBe("device-a")
    expect(manifest.sender.signing).toBe(pubA.signing)
    const blobText = readFileSync(join(transportDir, manifest.blob), "utf8")
    // Encrypted transport must not carry the plaintext marker.
    expect(blobText).not.toContain(MARKER)
    expect(readFileSync(manifestPath, "utf8")).not.toContain(MARKER)

    // when B pulls: core HPKE-unwraps with B's sealing key, verifies, writes via runMemoryTool
    const pulled = await pullNote({ agentDir: b.agentDir, transportDir, deviceID: b.deviceID, repo: b.repo, lock: b.lock, author: b.author })
    expect(pulled.path).toBe(NOTE_PATH)
    expect(pulled.sha256).toBe(sha256Hex(rawA))
    expect(pulled.senderID).toBe("device-a")
    expect(pulled.spaceId).toBe(pushed.spaceId)

    // then B repo shows the note at HEAD and on disk
    expect(await b.repo.show("HEAD", NOTE_PATH)).toContain(MARKER)
    expect(readFileSync(join(b.repoDir, NOTE_PATH), "utf8")).toContain(MARKER)
    expect(readE2eeStatus(b.agentDir)?.direction).toBe("pull")
    expect(readE2eeStatus(a.agentDir)?.direction).toBe("push")
  }, 30_000)

  test("#given a pushed blob #when one ciphertext byte is flipped in transport #then B pull fails and B repo is unchanged", async () => {
    // given
    await givenEnrolledPair()
    await pushNote({ agentDir: a.agentDir, transportDir, deviceID: a.deviceID, repo: a.repo, path: NOTE_PATH })
    const manifest = JSON.parse(readFileSync(join(transportDir, "manifest.json"), "utf8")) as { blob: string }
    const blobPath = join(transportDir, manifest.blob)
    const blob = JSON.parse(readFileSync(blobPath, "utf8")) as { ciphertext: string }
    const bytes = Buffer.from(blob.ciphertext, "base64url")
    bytes[0] = (bytes[0] ?? 0) ^ 0xff
    writeFileSync(blobPath, `${JSON.stringify({ ...blob, ciphertext: bytes.toString("base64url") }, null, 2)}\n`, "utf8")

    // when B pulls the tampered transport
    const failure = await pullNote({ agentDir: b.agentDir, transportDir, deviceID: b.deviceID, repo: b.repo, lock: b.lock, author: b.author }).then(
      () => null,
      (error: unknown) => error,
    )

    // then pull refuses (GCM/sha/signature verification) and B wrote nothing
    expect(failure).toBeInstanceOf(SyncE2eeError)
    expect(String(failure instanceof Error ? failure.message : failure)).toMatch(/decryption failed|sha256 mismatch|signature verification failed/)
    expect(await b.repo.lsTree("HEAD")).not.toContain(NOTE_PATH)
    expect(existsSync(join(b.repoDir, NOTE_PATH))).toBe(false)
    expect(readE2eeStatus(b.agentDir)).toBeNull()
  }, 30_000)

  test("#given device C was never enrolled #when C pulls #then refusal (no wrap / wrong key) and C repo is unchanged", async () => {
    // given
    const { pubB } = await givenEnrolledPair()
    ensureDeviceKeys(c.agentDir, c.deviceID)
    await initRepo(c)
    await pushNote({ agentDir: a.agentDir, transportDir, deviceID: a.deviceID, repo: a.repo, path: NOTE_PATH })
    const manifest = JSON.parse(readFileSync(join(transportDir, "manifest.json"), "utf8")) as {
      spaceId: string; wraps: Array<{ deviceID: string; wrap: string }>
    }
    const wrapB = manifest.wraps.find((wrap) => wrap.deviceID === "device-b")
    expect(wrapB).toBeDefined()

    // when C tries to open B's wrap with C's sealing key (wrong key)
    const cKeys = ensureDeviceKeys(c.agentDir, c.deviceID)
    expect(() => openSpaceKeyWrapSync(cKeys, wrapB?.wrap ?? "", manifest.spaceId)).toThrow()

    // when C pulls (no wrap enrolled for device-c)
    const failure = await pullNote({ agentDir: c.agentDir, transportDir, deviceID: c.deviceID, repo: c.repo, lock: c.lock, author: c.author }).then(
      () => null,
      (error: unknown) => error,
    )

    // then refusal, C repo untouched, B public key was the enrolled one
    expect(failure).toBeInstanceOf(SyncE2eeError)
    expect(String(failure instanceof Error ? failure.message : failure)).toContain("no space-key wrap for device device-c")
    expect(await c.repo.lsTree("HEAD")).not.toContain(NOTE_PATH)
    expect(existsSync(join(c.repoDir, NOTE_PATH))).toBe(false)
    expect(pubB.sealing).toMatch(/^[A-Za-z0-9_-]{43}$/)
  }, 30_000)

  test("#given TTY CLI deps #when sync push then pull run #then CLI round-trips, non-TTY refuses, and status shows last-sync", async () => {
    // given A note + enrolled B (same stand-in copy as engine tests)
    await givenEnrolledPair()

    // when push without a TTY
    const depsA: CliDeps = { isTTY: true, syncAgentDir: a.agentDir, syncTransportDir: transportDir, syncRepoDir: a.repoDir, syncNotePath: NOTE_PATH }
    const refused = runCli(["sync", "push"], { ...depsA, isTTY: false })
    // then exact TTY refusal
    expect(refused.code).toBe(1)
    expect(refused.lines).toEqual([TTY_REFUSAL])

    // when CLI push on a TTY
    const pushed = runCli(["sync", "push"], depsA)
    expect(pushed.code).toBe(0)
    expect(pushed.lines.join("\n")).toContain("sync push: pushed")
    expect(pushed.lines.join("\n")).toContain(NOTE_PATH)

    // when CLI pull on B (TTY)
    const depsB: CliDeps = { isTTY: true, syncAgentDir: b.agentDir, syncStateDir: b.agentDir, syncTransportDir: transportDir, syncRepoDir: b.repoDir, syncNotePath: NOTE_PATH }
    const pulled = runCli(["sync", "pull"], depsB)
    expect(pulled.code).toBe(0)
    expect(pulled.lines.join("\n")).toContain("sync pull: pulled")
    expect(await b.repo.show("HEAD", NOTE_PATH)).toContain(MARKER)

    // when status runs on B (explicit state dir, e2ee last-sync recorded)
    const status = runCli(["sync", "status"], { isTTY: false, syncStateDir: b.agentDir })
    expect(status.code).toBe(0)
    expect(status.lines.join("\n")).toContain("sync last-sync:")
    expect(status.lines.join("\n")).toContain("(pull)")
    expect(status.lines.join("\n")).toContain(NOTE_PATH)
  }, 30_000)
})
