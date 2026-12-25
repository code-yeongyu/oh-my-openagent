// given / when / then
// Honesty labels: the sync ceremonies in src/features/sync-ceremonies.ts persist
// LOCAL state (sync-state.json under <homeDir>/.omo/agent/) with a pin derived
// from the REAL device keypair pubkeys (sync-device-pubkey.json). They contact
// no network; transport encryption is exercised separately in sync-e2ee tests.
// In the first test, copying A's
// sync-state.json into instance B stands in for out-of-band delivery of an
// approved-device handoff of that pin/state file; no network or E2EE transfer
// is claimed or exercised there. The second test is a separate path: a REAL
// local git mirror round-trip (bare file:// remote in tmp) where A pushes via
// memory-core MirrorSync (push-only by design, no pull/fetch API) and B pulls
// via plain `git clone`, which is explicitly not MirrorSync.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  GitMemoryRepo,
  MirrorSync,
  createLockRecord,
  memoryWriterLockPath,
  runMemoryTool,
  withLock,
} from "@oh-my-opencode/memory-core"
import { runCli, type CliDeps } from "../src/cli/main.ts"

const TEST_PHRASE = "test-phrase-two-instance"
const PIN_RE = /^[0-9a-f]{16}$/
const NOTE_PATH = "notes/two-instance-note.md"
const NOTE_MARKER = "two-instance mirror note marker-7f3a"

interface StoredState {
  enabled: boolean
  phase: string
  deviceID: string
  createdAt: string
  trustPinFingerprint?: string
}

function pinFromPubkey(homeDir: string): string {
  const pub = JSON.parse(readFileSync(join(homeDir, ".omo", "agent", "sync-device-pubkey.json"), "utf8")) as { signing: string; sealing: string }
  const bytes = Buffer.concat([Buffer.from(pub.signing, "base64url"), Buffer.from(pub.sealing, "base64url")])
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16)
}

function statePathFor(homeDir: string): string {
  return join(homeDir, ".omo", "agent", "sync-state.json")
}

function readStateFor(homeDir: string): StoredState {
  return JSON.parse(readFileSync(statePathFor(homeDir), "utf8")) as StoredState
}

describe("sync ceremonies: two-instance local state round-trip", () => {
  let homeA = ""
  let homeB = ""

  function ttyDepsFor(homeDir: string): CliDeps {
    return { isTTY: true, homeDir, readLine: () => TEST_PHRASE }
  }

  beforeEach(() => {
    homeA = mkdtempSync(join(tmpdir(), "omo-port-sync-homeA-"))
    homeB = mkdtempSync(join(tmpdir(), "omo-port-sync-homeB-"))
  })

  afterEach(() => {
    rmSync(homeA, { recursive: true, force: true })
    rmSync(homeB, { recursive: true, force: true })
  })

  test("#given instance A enabled and approved #when A's sync-state.json is copied to instance B and B recovers #then B rotates the pin, B ownership shows the new pin, and stale A still shows the old pin (divergence, no silent merge)", () => {
    // given instance A (tmp homeA): enable then approve, pin is P_A
    const depsA = ttyDepsFor(homeA)
    const enabledA = runCli(["sync", "enable"], depsA)
    expect(enabledA.code).toBe(0)
    expect(enabledA.lines.join("\n")).toContain("device keypair generated")
    const approvedA = runCli(["sync", "approve"], depsA)
    expect(approvedA.code).toBe(0)
    expect(approvedA.lines.join("\n")).toContain("enrollment-ready")
    expect(approvedA.lines.join("\n")).toContain("device key fingerprint")

    const stateA = readStateFor(homeA)
    const pinPA = stateA.trustPinFingerprint ?? ""
    const deviceID = stateA.deviceID
    expect(stateA.phase).toBe("approved")
    expect(pinPA).toMatch(PIN_RE)
    expect(pinPA).toBe(pinFromPubkey(homeA))
    const rawAAtApproval = readFileSync(statePathFor(homeA), "utf8")
    expect(rawAAtApproval).not.toContain(TEST_PHRASE)

    // Transfer: file copy stands in for out-of-band approved-device handoff
    // delivery of the pin/state file. No network/E2EE claimed for this step.
    mkdirSync(join(homeB, ".omo", "agent"), { recursive: true })
    copyFileSync(statePathFor(homeA), statePathFor(homeB))
    expect(existsSync(statePathFor(homeB))).toBe(true)

    // when instance B (tmp homeB) reads status
    const statusB = runCli(["sync", "status"], ttyDepsFor(homeB))
    // then B shows approved with the same pin P_A and same deviceID
    expect(statusB.code).toBe(0)
    const statusBOut = statusB.lines.join("\n")
    expect(statusBOut).toContain("sync status: enabled")
    expect(statusBOut).toContain("phase: approved")
    expect(statusBOut).toContain(`deviceID: ${deviceID}`)
    expect(statusBOut).toContain(pinPA)
    expect(statusBOut).toContain("device key fingerprint")
    const stateBBeforeRecover = readStateFor(homeB)
    expect(stateBBeforeRecover.phase).toBe("approved")
    expect(stateBBeforeRecover.deviceID).toBe(deviceID)
    expect(stateBBeforeRecover.trustPinFingerprint).toBe(pinPA)
    expect(stateBBeforeRecover.createdAt).toBe(stateA.createdAt)

    // when B recovers
    const recoveredB = runCli(["sync", "recover"], ttyDepsFor(homeB))
    // then the pin rotates to P_B != P_A and the deviceID is unchanged
    expect(recoveredB.code).toBe(0)
    expect(recoveredB.lines.join("\n")).toContain("device keypair rotated")
    const stateB = readStateFor(homeB)
    const pinPB = stateB.trustPinFingerprint ?? ""
    expect(stateB.phase).toBe("recovered")
    expect(stateB.deviceID).toBe(deviceID)
    expect(pinPB).toMatch(PIN_RE)
    expect(pinPB).not.toBe(pinPA)
    expect(pinPB).toBe(pinFromPubkey(homeB))
    expect(recoveredB.lines.join("\n")).toContain(pinPB)
    expect(recoveredB.lines.join("\n")).not.toContain(TEST_PHRASE)
    expect(readFileSync(statePathFor(homeB), "utf8")).not.toContain(TEST_PHRASE)

    // then stale A still shows P_A: divergence is visible, no silent merge
    const statusA = runCli(["sync", "status"], ttyDepsFor(homeA))
    expect(statusA.code).toBe(0)
    const statusAOut = statusA.lines.join("\n")
    expect(statusAOut).toContain("phase: approved")
    expect(statusAOut).toContain(`deviceID: ${deviceID}`)
    expect(statusAOut).toContain(pinPA)
    expect(statusAOut).not.toContain(pinPB)
    expect(readStateFor(homeA).trustPinFingerprint).toBe(pinPA)
    expect(readStateFor(homeA).phase).toBe("approved")
    expect(readFileSync(statePathFor(homeA), "utf8")).toBe(rawAAtApproval)

    // then B ownership returns the same deviceID and the rotated pin P_B
    const ownershipB = runCli(["sync", "ownership"], ttyDepsFor(homeB))
    expect(ownershipB.code).toBe(0)
    const ownershipBOut = ownershipB.lines.join("\n")
    expect(ownershipBOut).toContain(`owner deviceID: ${deviceID}`)
    expect(ownershipBOut).toContain(pinPB)
    expect(ownershipBOut).toContain("phase: recovered")
    expect(ownershipBOut).toContain("device key fingerprint")
    expect(ownershipBOut).not.toContain(pinPA)
  })

  test("#given two memory repos and a bare file:// remote in tmp #when A writes a note via runMemoryTool and pushes via MirrorSync #then B git-clones the remote and reads the note (MirrorSync is push-only with no pull API; B pull is plain git clone, not MirrorSync)", async () => {
    // given instance A memory repo, instance B clone target, bare remote
    const repoDirA = join(homeA, "memory-repo-a")
    const locksDirA = join(homeA, "memory-locks-a")
    const bareDir = join(homeA, "memory-mirror-bare.git")
    const cloneDirB = join(homeB, "memory-repo-b")
    mkdirSync(locksDirA, { recursive: true })
    mkdirSync(bareDir, { recursive: true })

    const bareInit = spawnSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bareDir], {
      encoding: "utf8",
    })
    expect(bareInit.status).toBe(0)

    const repoA = new GitMemoryRepo({ dir: repoDirA, agentId: "agent-a" })
    await repoA.init({ authorName: "omo-opencode-port" })

    const lock = async <T>(domain: string, operation: () => Promise<T>): Promise<T> => {
      if (domain !== "memory-write") throw new Error(`unsupported lock domain '${domain}'`)
      const record = await createLockRecord("two-instance mirror test")
      return withLock(memoryWriterLockPath(locksDirA), record, operation, { waitTimeoutMs: 5_000 })
    }

    // when A writes a memory note via the real memory-core write path
    const written = await runMemoryTool({
      repo: repoA,
      lock,
      params: {
        command: "create",
        reason: "two-instance mirror round-trip",
        author: { agentId: "agent-a", authorName: "omo-opencode-port", authorEmail: "port@omo.local" },
        file_path: NOTE_PATH,
        description: NOTE_MARKER,
        file_text: `${NOTE_MARKER}\n`,
      },
    })
    expect(written.commit).toBeDefined()
    expect(await repoA.show("HEAD", NOTE_PATH)).toContain(NOTE_MARKER)

    // when A pushes main to the bare file:// remote via MirrorSync
    const mirrorA = new MirrorSync({ repo: repoA })
    const setResult = await mirrorA.set(`file://${bareDir}`)
    expect(setResult.pushed).toBe(true)
    expect(setResult.detail).toBe("")
    expect(setResult.url).toBe(`file://${bareDir}`)
    expect((await mirrorA.status()).aheadCount).toBe(0)

    // when B pulls by plain git clone of the file:// remote (MirrorSync has
    // deliberately no pull/fetch/import entry point, so B cannot use it here)
    const clone = spawnSync("git", ["clone", "--quiet", `file://${bareDir}`, cloneDirB], { encoding: "utf8" })
    expect(clone.status).toBe(0)

    // then B reads the note from its cloned repo at HEAD and on disk
    const repoB = new GitMemoryRepo({ dir: cloneDirB, agentId: "agent-b" })
    expect(await repoB.lsTree("HEAD")).toContain(NOTE_PATH)
    expect(await repoB.show("HEAD", NOTE_PATH)).toContain(NOTE_MARKER)
    expect(readFileSync(join(cloneDirB, NOTE_PATH), "utf8")).toContain(NOTE_MARKER)
  }, 30_000)
})
