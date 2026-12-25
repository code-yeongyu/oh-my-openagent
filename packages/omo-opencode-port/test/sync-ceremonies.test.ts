// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SYNC_CONTRACT_VERSION } from "@oh-my-opencode/memory-core/sync-capabilities"
import { runCli, type CliDeps } from "../src/cli/main.ts"
import { deviceKeysPath, devicePubkeyPath, ensureDeviceKeys } from "../src/features/sync-e2ee.ts"

const TTY_REFUSAL = "TTY required; phrase ceremonies never run in tools"
const CLI_SECRET_REFUSAL = "secret refused in CLI args; use interactive prompt"
const PHRASE_PROMPT = "enter sync phrase (not stored): "
const TEST_PHRASE = "test-phrase"
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PIN_RE = /^[0-9a-f]{16}$/
const PUBKEY_RE = /^[A-Za-z0-9_-]{43}$/
const PIN_WORDING = "device key fingerprint (enrollment pin; transport encryption via sync push/pull)"

interface StoredState {
  enabled: boolean
  phase: string
  deviceID: string
  createdAt: string
  trustPinFingerprint?: string
}

interface StoredPubkey {
  deviceID: string
  signing: string
  sealing: string
}

/** Old simulation pin, kept only to assert the stored pin no longer derives from deviceID. */
function deviceIDPin(deviceID: string): string {
  return createHash("sha256").update(deviceID, "utf8").digest("hex").slice(0, 16)
}

/** Real derivation: sha256(signingBytes || sealingBytes)[:16] from sync-device-pubkey.json. */
function pinFromPubkey(pubkey: { signing: string; sealing: string }): string {
  const bytes = Buffer.concat([Buffer.from(pubkey.signing, "base64url"), Buffer.from(pubkey.sealing, "base64url")])
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16)
}

describe("sync ceremonies (companion CLI, local state machine)", () => {
  let stateDir = ""
  let prompts: string[] = []

  function ttyDeps(overrides: Partial<CliDeps> = {}): CliDeps {
    return {
      isTTY: true,
      syncStateDir: stateDir,
      readLine: (prompt: string) => {
        prompts.push(prompt)
        return TEST_PHRASE
      },
      ...overrides,
    }
  }

  function statePath(): string {
    return join(stateDir, "sync-state.json")
  }

  function readState(): StoredState {
    return JSON.parse(readFileSync(statePath(), "utf8")) as StoredState
  }

  function readRawState(): string {
    return readFileSync(statePath(), "utf8")
  }

  function readPubkey(): StoredPubkey {
    return JSON.parse(readFileSync(devicePubkeyPath(stateDir), "utf8")) as StoredPubkey
  }

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "omo-port-sync-"))
    prompts = []
  })

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true })
  })

  test("#given no TTY and no explicit state location #when sync ceremonies and bare status run #then exact legacy refusal", () => {
    // given / when
    for (const sub of ["enable", "approve", "recover", "ownership", "status"]) {
      const result = runCli(["sync", sub], { isTTY: false })
      // then
      expect(result.code).toBe(1)
      expect(result.lines).toEqual([TTY_REFUSAL])
    }
  })

  test("#given no TTY but an explicit syncStateDir #when status runs #then TTY-free status reads state", () => {
    // given
    const deps = ttyDeps()
    expect(runCli(["sync", "enable"], deps).code).toBe(0)
    // when
    const result = runCli(["sync", "status"], { isTTY: false, syncStateDir: stateDir })
    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("phase: awaiting-approval")
  })

  test("#given a TTY #when enable then approve then status then recover then ownership #then phases and pin transitions persist", () => {
    // given
    const deps = ttyDeps()

    // when enable
    const enabled = runCli(["sync", "enable"], deps)
    // then
    expect(enabled.code).toBe(0)
    expect(existsSync(statePath())).toBe(true)
    const afterEnable = readState()
    expect(afterEnable.enabled).toBe(true)
    expect(afterEnable.phase).toBe("awaiting-approval")
    expect(afterEnable.deviceID).toMatch(UUID_RE)
    expect(typeof afterEnable.createdAt).toBe("string")
    expect(afterEnable.createdAt).not.toBe("")
    expect(afterEnable.trustPinFingerprint).toBeUndefined()
    expect(enabled.lines.join("\n")).toContain(afterEnable.deviceID)
    expect(enabled.lines.join("\n")).toContain(SYNC_CONTRACT_VERSION)
    expect(enabled.lines.join("\n")).toContain("device keypair generated")
    expect(enabled.lines.join("\n")).toContain("transport encryption via sync push/pull")
    // then enable generated the real device keypair beside the state file
    expect(existsSync(deviceKeysPath(stateDir))).toBe(true)
    expect(statSync(deviceKeysPath(stateDir)).mode & 0o777).toBe(0o600)
    expect(existsSync(devicePubkeyPath(stateDir))).toBe(true)
    const pubkeyAtEnable = readPubkey()
    expect(pubkeyAtEnable.deviceID).toBe(afterEnable.deviceID)
    expect(pubkeyAtEnable.signing).toMatch(PUBKEY_RE)
    expect(pubkeyAtEnable.sealing).toMatch(PUBKEY_RE)
    expect(prompts).toEqual([PHRASE_PROMPT])
    expect(enabled.lines.join("\n")).not.toContain(TEST_PHRASE)
    expect(readRawState()).not.toContain(TEST_PHRASE)

    // when approve
    const approved = runCli(["sync", "approve"], deps)
    // then
    expect(approved.code).toBe(0)
    const afterApprove = readState()
    const pubkeyAtApprove = readPubkey()
    const approvePin = pinFromPubkey(pubkeyAtApprove)
    expect(afterApprove.phase).toBe("approved")
    expect(afterApprove.deviceID).toBe(afterEnable.deviceID)
    expect(pubkeyAtApprove.deviceID).toBe(afterApprove.deviceID)
    expect(pubkeyAtApprove.signing).toBe(pubkeyAtEnable.signing)
    expect(pubkeyAtApprove.sealing).toBe(pubkeyAtEnable.sealing)
    expect(afterApprove.trustPinFingerprint).toBe(approvePin)
    expect(afterApprove.trustPinFingerprint).toMatch(PIN_RE)
    expect(approvePin).not.toBe(deviceIDPin(afterApprove.deviceID))
    const approveOut = approved.lines.join("\n")
    expect(approveOut).toContain(approvePin)
    expect(approveOut).toContain(PIN_WORDING)
    expect(approveOut).toContain("enrollment-ready")
    expect(approveOut).not.toContain("local pin")
    expect(approveOut).not.toContain("NOT E2EE proof")
    expect(approveOut).not.toContain(TEST_PHRASE)
    expect(readRawState()).not.toContain(TEST_PHRASE)

    // when status (TTY)
    const status = runCli(["sync", "status"], deps)
    // then
    expect(status.code).toBe(0)
    const statusOut = status.lines.join("\n")
    expect(statusOut).toContain("sync status: enabled")
    expect(statusOut).toContain("phase: approved")
    expect(statusOut).toContain(afterApprove.deviceID)
    expect(statusOut).toContain(approvePin)
    expect(statusOut).toContain(PIN_WORDING)

    // when recover
    const recovered = runCli(["sync", "recover"], deps)
    // then
    expect(recovered.code).toBe(0)
    const afterRecover = readState()
    // then recover regenerated the keypair: deviceID stable, pubkey and pin rotated
    const pubkeyAtRecover = readPubkey()
    expect(pubkeyAtRecover.deviceID).toBe(afterEnable.deviceID)
    expect(pubkeyAtRecover.signing).not.toBe(pubkeyAtApprove.signing)
    expect(pubkeyAtRecover.sealing).not.toBe(pubkeyAtApprove.sealing)
    expect(afterRecover.phase).toBe("recovered")
    expect(afterRecover.deviceID).toBe(afterEnable.deviceID)
    expect(afterRecover.trustPinFingerprint).toBeDefined()
    expect(afterRecover.trustPinFingerprint).toMatch(PIN_RE)
    expect(afterRecover.trustPinFingerprint).toBe(pinFromPubkey(pubkeyAtRecover))
    expect(afterRecover.trustPinFingerprint).not.toBe(approvePin)
    expect(recovered.lines.join("\n")).toContain(afterRecover.trustPinFingerprint ?? "")
    expect(recovered.lines.join("\n")).toContain(PIN_WORDING)
    expect(recovered.lines.join("\n")).toContain("device keypair rotated, same deviceID")
    expect(recovered.lines.join("\n")).not.toContain("local pin")
    expect(recovered.lines.join("\n")).not.toContain("NOT E2EE proof")
    expect(recovered.lines.join("\n")).not.toContain(TEST_PHRASE)
    expect(readRawState()).not.toContain(TEST_PHRASE)
    expect(prompts).toEqual([PHRASE_PROMPT, PHRASE_PROMPT])

    // when ownership
    const ownership = runCli(["sync", "ownership"], deps)
    // then
    expect(ownership.code).toBe(0)
    const ownershipOut = ownership.lines.join("\n")
    expect(ownershipOut).toContain(afterRecover.deviceID)
    expect(ownershipOut).toContain(afterRecover.trustPinFingerprint ?? "")
    expect(ownershipOut).toContain(PIN_WORDING)
    expect(ownershipOut).toContain("phase: recovered")
    expect(ownershipOut).not.toContain("local pin")
    expect(ownershipOut).not.toContain(TEST_PHRASE)

    // then the phrase never lands in the state file in any field
    const raw = readRawState()
    expect(raw).not.toContain(TEST_PHRASE)
    expect(Object.keys(readState()).some((key) => key.toLowerCase().includes("phrase"))).toBe(false)
  })

  test("#given a TTY with an async readLine #when enable runs #then phrase is still absent from output and state", async () => {
    // given
    const deps: CliDeps = {
      isTTY: true,
      syncStateDir: stateDir,
      readLine: async () => "test-phrase-async-value",
    }
    // when
    const result = runCli(["sync", "enable"], deps)
    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).not.toContain("test-phrase-async-value")
    expect(readRawState()).not.toContain("test-phrase-async-value")
    expect(readState().phase).toBe("awaiting-approval")
  })

  test("#given no state #when approve runs on a TTY #then invalid transition refuses with code 1", () => {
    // given / when
    const result = runCli(["sync", "approve"], ttyDeps())
    // then
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("refused")
    expect(result.lines.join("\n")).toContain("not enabled")
    expect(existsSync(statePath())).toBe(false)
  })

  test("#given enabled but not approved #when recover or ownership runs #then invalid transitions refuse", () => {
    // given
    const deps = ttyDeps()
    expect(runCli(["sync", "enable"], deps).code).toBe(0)
    const deviceID = readState().deviceID
    // when / then
    const recover = runCli(["sync", "recover"], deps)
    expect(recover.code).toBe(1)
    expect(recover.lines.join("\n")).toContain("expected phase: approved")
    expect(recover.lines.join("\n")).toContain("actual phase: awaiting-approval")

    const ownership = runCli(["sync", "ownership"], deps)
    expect(ownership.code).toBe(1)
    expect(ownership.lines.join("\n")).toContain("refused")
    expect(readState().phase).toBe("awaiting-approval")
    expect(readState().deviceID).toBe(deviceID)

    // enable again is also an invalid transition and must not rotate the device or its keypair
    const signingBeforeAgain = readPubkey().signing
    const again = runCli(["sync", "enable"], deps)
    expect(again.code).toBe(1)
    expect(again.lines.join("\n")).toContain("already enabled")
    expect(readState().deviceID).toBe(deviceID)
    expect(readPubkey().signing).toBe(signingBeforeAgain)
  })

  test("#given approved state #when approve or recover runs twice #then second transitions refuse", () => {
    // given
    const deps = ttyDeps()
    expect(runCli(["sync", "enable"], deps).code).toBe(0)
    expect(runCli(["sync", "approve"], deps).code).toBe(0)
    // when / then
    const approveAgain = runCli(["sync", "approve"], deps)
    expect(approveAgain.code).toBe(1)
    expect(approveAgain.lines.join("\n")).toContain("expected phase: awaiting-approval")
    expect(approveAgain.lines.join("\n")).toContain("actual phase: approved")

    expect(runCli(["sync", "recover"], deps).code).toBe(0)
    const recoverAgain = runCli(["sync", "recover"], deps)
    expect(recoverAgain.code).toBe(1)
    expect(recoverAgain.lines.join("\n")).toContain("actual phase: recovered")
    expect(readState().phase).toBe("recovered")
  })

  test("#given secret-like argv flags #when a sync ceremony runs #then it refuses without echoing the value", () => {
    // given
    const secretValue = "argv-secret-value-9f3"
    const attempts: Array<[string[], CliDeps]> = [
      [["sync", "enable", "--phrase", secretValue], ttyDeps()],
      [["sync", "enable", `--phrase=${secretValue}`], ttyDeps()],
      [["sync", "approve", `--token=${secretValue}`], ttyDeps()],
      [["sync", "recover", "--secret", secretValue], ttyDeps()],
      [["sync", "status", `--token=${secretValue}`], { isTTY: false, syncStateDir: stateDir }],
    ]
    for (const [argv, deps] of attempts) {
      // when
      const result = runCli(argv, deps)
      // then
      expect(result.code).toBe(1)
      expect(result.lines).toEqual([CLI_SECRET_REFUSAL])
      expect(result.lines.join("\n")).not.toContain(secretValue)
    }
    expect(existsSync(statePath())).toBe(false)
    expect(existsSync(deviceKeysPath(stateDir))).toBe(false)
    expect(existsSync(devicePubkeyPath(stateDir))).toBe(false)
    expect(prompts).toEqual([])
  })

  test("#given a homeDir #when enable runs on a TTY #then state lands under <homeDir>/.omo/agent/sync-state.json", () => {
    // given
    const home = mkdtempSync(join(tmpdir(), "omo-port-sync-home-"))
    try {
      // when
      const result = runCli(["sync", "enable"], { isTTY: true, homeDir: home, readLine: () => TEST_PHRASE })
      // then
      expect(result.code).toBe(0)
      const expectedPath = join(home, ".omo", "agent", "sync-state.json")
      expect(existsSync(expectedPath)).toBe(true)
      const stored = JSON.parse(readFileSync(expectedPath, "utf8")) as StoredState
      expect(stored.phase).toBe("awaiting-approval")
      expect(readFileSync(expectedPath, "utf8")).not.toContain(TEST_PHRASE)
      const agentDir = join(home, ".omo", "agent")
      expect(existsSync(deviceKeysPath(agentDir))).toBe(true)
      const homePubkey = JSON.parse(readFileSync(devicePubkeyPath(agentDir), "utf8")) as StoredPubkey
      expect(homePubkey.deviceID).toBe(stored.deviceID)
      expect(homePubkey.signing).toMatch(PUBKEY_RE)
      expect(homePubkey.sealing).toMatch(PUBKEY_RE)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("#given device keys already exist in the agent dir #when enable then approve run #then ceremony adopts that deviceID and pins its pubkey", () => {
    // given keypair material already present (for example from sync push/pull)
    const preset = ensureDeviceKeys(stateDir, "preset-device-for-ceremony")
    const deps = ttyDeps()
    // when
    const enabled = runCli(["sync", "enable"], deps)
    const approved = runCli(["sync", "approve"], deps)
    // then
    expect(enabled.code).toBe(0)
    expect(approved.code).toBe(0)
    expect(readState().deviceID).toBe("preset-device-for-ceremony")
    expect(readPubkey().deviceID).toBe("preset-device-for-ceremony")
    expect(readPubkey().signing).toBe(preset.signing)
    expect(readPubkey().sealing).toBe(preset.sealing)
    expect(readState().trustPinFingerprint).toBe(pinFromPubkey(readPubkey()))
    expect(readState().trustPinFingerprint).not.toBe(deviceIDPin("preset-device-for-ceremony"))
    expect(approved.lines.join("\n")).toContain(PIN_WORDING)
  })

  test("#given no state on a TTY #when status runs #then disabled", () => {
    // given / when
    const result = runCli(["sync", "status"], ttyDeps())
    // then
    expect(result.code).toBe(0)
    expect(result.lines).toEqual(["sync status: disabled"])
  })

  test("#given an unknown sync subcommand #when runCli runs #then usage refusal is preserved", () => {
    // given / when
    const result = runCli(["sync", "bogus"], ttyDeps())
    // then
    expect(result.code).toBe(1)
    expect(result.lines.join("\n")).toContain("unknown sync subcommand: bogus")
  })
})
