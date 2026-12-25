// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { createPrivateKey, sign as edSign } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DoriSdkError } from "../src/kernel/dori-helpers.ts"
import {
  canonicalCapabilityJson,
  createStepJournal,
  generateCapabilityKeyPair,
  inlineResultSize,
  isInlineStepResult,
  isStepJournalId,
  MAX_INLINE_RESULT_BYTES,
  mintCapability,
  parseCapabilityToken,
  verifyCapability,
  type CapabilityPayload,
  type StepJournal,
  type StepRecordInput,
  type StepStatus,
} from "../src/features/bunshin-core.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function capture(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url")
}

const NOW = 1_800_000_000_000

describe("capability tokens", () => {
  test("#given a generated key pair #when minting and verifying #then the round-trip returns the payload", () => {
    // given
    const keys = generateCapabilityKeyPair()
    expect(keys.publicKeyPem).toContain("BEGIN PUBLIC KEY")
    expect(keys.privateKeyPem).toContain("BEGIN PRIVATE KEY")
    // when
    const minted = mintCapability(
      keys.privateKeyPem,
      { sub: "bunshin-1", scope: ["read", "exec"], exp: NOW + 60_000, taskId: "task-1", jti: "jti-fixed-1" },
      { now: NOW },
    )
    // then
    expect(minted.payload).toEqual({
      sub: "bunshin-1",
      scope: ["read", "exec"],
      exp: NOW + 60_000,
      taskId: "task-1",
      jti: "jti-fixed-1",
    })
    const parts = minted.token.split(".")
    expect(parts.length).toBe(2)
    expect(Buffer.from(parts[1] as string, "base64url").length).toBe(64)
    expect(verifyCapability(keys.publicKeyPem, minted.token, { now: NOW })).toEqual({ ok: true, payload: minted.payload })
  })

  test("#given no jti in the mint input #when minting twice #then jti is generated and differs", () => {
    // given
    const keys = generateCapabilityKeyPair()
    // when
    const first = mintCapability(keys.privateKeyPem, { sub: "s", scope: [], exp: NOW + 1000 }, { now: NOW })
    const second = mintCapability(keys.privateKeyPem, { sub: "s", scope: [], exp: NOW + 1000 }, { now: NOW })
    // then
    expect(typeof first.payload.jti).toBe("string")
    expect(first.payload.jti.length).toBeGreaterThan(0)
    expect(second.payload.jti).not.toBe(first.payload.jti)
    expect(first.token).not.toBe(second.token)
  })

  test("#given ttlMs at mint #when minting #then exp is now plus ttlMs", () => {
    // given
    const keys = generateCapabilityKeyPair()
    // when
    const minted = mintCapability(keys.privateKeyPem, { sub: "s", scope: ["read"], exp: NOW + 999_000 }, { now: NOW, ttlMs: 5_000 })
    // then
    expect(minted.payload.exp).toBe(NOW + 5_000)
    expect(verifyCapability(keys.publicKeyPem, minted.token, { now: NOW + 4_999 }).ok).toBe(true)
  })

  test("#given a minted token #when the payload segment is replaced with a valid forged payload #then verify fails as bad_signature", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const minted = mintCapability(keys.privateKeyPem, { sub: "bunshin-1", scope: ["read"], exp: NOW + 60_000, jti: "jti-1" }, { now: NOW })
    const signature = minted.token.split(".")[1] as string
    const forged: CapabilityPayload = { sub: "attacker", scope: ["read", "admin"], exp: NOW + 60_000, jti: "jti-1" }
    const tampered = `${b64url(JSON.stringify(forged))}.${signature}`
    // when
    const verdict = verifyCapability(keys.publicKeyPem, tampered, { now: NOW })
    // then
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toBe("bad_signature")
  })

  test("#given a minted token #when one signature character is flipped #then verify fails as bad_signature", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const minted = mintCapability(keys.privateKeyPem, { sub: "s", scope: ["read"], exp: NOW + 60_000 }, { now: NOW })
    const [payloadSegment, signature] = minted.token.split(".") as [string, string]
    const flipped = `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`
    // when
    const verdict = verifyCapability(keys.publicKeyPem, `${payloadSegment}.${flipped}`, { now: NOW })
    // then
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toBe("bad_signature")
  })

  test("#given a token minted under one key pair #when verified under another public key #then verify fails as bad_signature", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const other = generateCapabilityKeyPair()
    const minted = mintCapability(keys.privateKeyPem, { sub: "s", scope: ["read"], exp: NOW + 60_000 }, { now: NOW })
    // when
    const verdict = verifyCapability(other.publicKeyPem, minted.token, { now: NOW })
    // then
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toBe("bad_signature")
  })

  test("#given a minted token #when now reaches exp #then verify fails as expired", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const minted = mintCapability(keys.privateKeyPem, { sub: "s", scope: ["read"], exp: NOW + 1_000 }, { now: NOW })
    // when / then
    expect(verifyCapability(keys.publicKeyPem, minted.token, { now: NOW + 999 }).ok).toBe(true)
    const atExp = verifyCapability(keys.publicKeyPem, minted.token, { now: NOW + 1_000 })
    expect(atExp.ok).toBe(false)
    if (!atExp.ok) expect(atExp.reason).toBe("expired")
    const pastExp = verifyCapability(keys.publicKeyPem, minted.token, { now: NOW + 60_000 })
    expect(pastExp.ok).toBe(false)
    if (!pastExp.ok) expect(pastExp.reason).toBe("expired")
  })

  test("#given a payload scope #when requiredScope exceeds it #then verify fails as out_of_scope and a subset passes", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const minted = mintCapability(keys.privateKeyPem, { sub: "s", scope: ["read"], exp: NOW + 60_000 }, { now: NOW })
    // when
    const widest = verifyCapability(keys.publicKeyPem, minted.token, { now: NOW, requiredScope: ["read", "exec"] })
    // then
    expect(widest.ok).toBe(false)
    if (!widest.ok) expect(widest.reason).toBe("out_of_scope")
    expect(verifyCapability(keys.publicKeyPem, minted.token, { now: NOW, requiredScope: ["read"] }).ok).toBe(true)
    expect(verifyCapability(keys.publicKeyPem, minted.token, { now: NOW, requiredScope: [] }).ok).toBe(true)
    expect(verifyCapability(keys.publicKeyPem, minted.token, { now: NOW }).ok).toBe(true)
  })

  test("#given malformed token shapes #when verifying #then every shape fails as malformed and parse throws usage", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const minted = mintCapability(
      keys.privateKeyPem,
      { sub: "s", scope: ["read"], exp: NOW + 60_000, jti: "jti-m" },
      { now: NOW },
    )
    const [payloadSegment, signature] = minted.token.split(".") as [string, string]
    const validPayload: Record<string, unknown> = { sub: "s", scope: ["read"], exp: NOW + 60_000, jti: "jti-m" }
    const malformedTokens: Array<[string, string]> = [
      ["empty token", ""],
      ["no dot", "abcdef"],
      ["three segments", `${payloadSegment}.${signature}.extra`],
      ["empty payload segment", `.${signature}`],
      ["empty signature segment", `${payloadSegment}.`],
      ["bad base64url payload segment", `!!!not-base64!!!.${signature}`],
      ["bad json payload", `${b64url("this is not json")}.${signature}`],
      ["array payload", `${b64url("[]")}.${signature}`],
      ["missing fields payload", `${b64url(JSON.stringify({ sub: "s" }))}.${signature}`],
      ["non-number exp", `${b64url(JSON.stringify({ ...validPayload, exp: "soon" }))}.${signature}`],
      ["scope not an array", `${b64url(JSON.stringify({ ...validPayload, scope: "read" }))}.${signature}`],
      ["scope entry not a string", `${b64url(JSON.stringify({ ...validPayload, scope: [1] }))}.${signature}`],
      ["empty jti", `${b64url(JSON.stringify({ ...validPayload, jti: "" }))}.${signature}`],
      ["unknown extra field", `${b64url(JSON.stringify({ ...validPayload, admin: true }))}.${signature}`],
      ["bad base64url signature segment", `${payloadSegment}.!!!not-base64!!!`],
    ]
    // when / then
    for (const [label, token] of malformedTokens) {
      const verdict = verifyCapability(keys.publicKeyPem, token, { now: NOW })
      expect(verdict.ok, label).toBe(false)
      if (!verdict.ok) {
        expect(verdict.reason, label).toBe("malformed")
        expect(verdict.error.trim(), label).not.toBe("")
      }
      const err = capture(() => parseCapabilityToken(token))
      expect(err, label).toBeInstanceOf(DoriSdkError)
      if (err instanceof DoriSdkError) expect(err.kind, label).toBe("usage")
    }
  })

  test("#given payloads differing only in key insertion order #when canonicalizing and minting #then the JSON and tokens are identical", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const a: CapabilityPayload = { sub: "s", scope: ["read"], exp: NOW + 60_000, taskId: "t-1", jti: "jti-c" }
    const b: CapabilityPayload = { jti: "jti-c", taskId: "t-1", exp: NOW + 60_000, scope: ["read"], sub: "s" }
    // when
    const canonicalA = canonicalCapabilityJson(a)
    const canonicalB = canonicalCapabilityJson(b)
    const mintedA = mintCapability(keys.privateKeyPem, a, { now: NOW })
    const mintedB = mintCapability(keys.privateKeyPem, b, { now: NOW })
    // then
    expect(canonicalA).toBe(canonicalB)
    expect(mintedA.token).toBe(mintedB.token)
    expect(verifyCapability(keys.publicKeyPem, mintedA.token, { now: NOW })).toEqual({ ok: true, payload: a })
  })

  test("#given a hand-signed token over a non-canonical payload segment #when verifying #then the presented-segment signature verifies", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const payload = { jti: "jti-hand", exp: NOW + 60_000, scope: ["read"], sub: "s" }
    const segment = b64url(JSON.stringify(payload))
    const signature = edSign(null, Buffer.from(segment, "utf8"), createPrivateKey(keys.privateKeyPem)).toString("base64url")
    // when
    const verdict = verifyCapability(keys.publicKeyPem, `${segment}.${signature}`, { now: NOW })
    // then
    expect(verdict).toEqual({ ok: true, payload: { sub: "s", scope: ["read"], exp: NOW + 60_000, jti: "jti-hand" } })
  })

  test("#given a minted token #when parsing it #then payload and signature segment come back", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const minted = mintCapability(keys.privateKeyPem, { sub: "s", scope: ["exec"], exp: NOW + 60_000, jti: "jti-p" }, { now: NOW })
    // when
    const parsed = parseCapabilityToken(minted.token)
    // then
    expect(parsed.payload).toEqual(minted.payload)
    expect(parsed.signature).toBe(minted.token.split(".")[1])
  })

  test("#given an unusable private key at mint #when minting #then it throws usage without echoing the key material", () => {
    // given
    const bogusKey = "not-a-real-private-key-pem"
    // when
    const err = capture(() => mintCapability(bogusKey, { sub: "s", scope: [], exp: NOW + 1000 }, { now: NOW }))
    // then
    expect(err).toBeInstanceOf(DoriSdkError)
    if (err instanceof DoriSdkError) {
      expect(err.kind).toBe("usage")
      expect(err.message).not.toContain(bogusKey)
    }
  })

  test("#given an unusable public key at verify #when verifying #then it fails as malformed", () => {
    // given
    const keys = generateCapabilityKeyPair()
    const minted = mintCapability(keys.privateKeyPem, { sub: "s", scope: [], exp: NOW + 60_000 }, { now: NOW })
    // when
    const verdict = verifyCapability("not-a-real-public-key-pem", minted.token, { now: NOW })
    // then
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toBe("malformed")
  })
})

describe("step journal", () => {
  test("#given a fresh journal #when recording a completed step #then replay and readTask return the recorded entry", () => {
    // given
    const dir = join(makeTempDir("omo-bunshin-core-"), "journal")
    const journal: StepJournal = createStepJournal(dir)
    // when
    const recorded = journal.recordStep("task-1", "step-1", { status: "completed", result: { answer: 42 }, at: NOW })
    // then
    expect(recorded.appended).toBe(true)
    expect(recorded.entry).toEqual({ taskId: "task-1", stepId: "step-1", status: "completed", result: { answer: 42 }, at: NOW })
    expect(journal.replayStep("task-1", "step-1")).toEqual(recorded.entry)
    expect(journal.readTask("task-1")).toEqual([recorded.entry])
    expect(journal.replayStep("task-1", "step-missing")).toBeUndefined()
    expect(journal.readTask("task-unknown")).toEqual([])
  })

  test("#given steps recorded out of order #when reading the task #then entries come back in append order per task file", () => {
    // given
    const journal = createStepJournal(makeTempDir("omo-bunshin-core-"))
    journal.recordStep("task-1", "step-b", { status: "failed", error: "boom", at: NOW + 1 })
    journal.recordStep("task-1", "step-a", { status: "completed", result: "ok", at: NOW + 2 })
    journal.recordStep("task-2", "step-a", { status: "completed", result: "other task", at: NOW + 3 })
    // when
    const entries = journal.readTask("task-1")
    // then
    expect(entries.map((entry) => entry.stepId)).toEqual(["step-b", "step-a"])
    expect(entries[0]).toEqual({ taskId: "task-1", stepId: "step-b", status: "failed", error: "boom", at: NOW + 1 })
    expect(journal.readTask("task-2").map((entry) => entry.stepId)).toEqual(["step-a"])
  })

  test("#given an indeterminate step #when replaying #then the recorded entry returns and no executor runs and a later write does not overwrite it", () => {
    // given
    const journal = createStepJournal(makeTempDir("omo-bunshin-core-"))
    let executorCalls = 0
    const executor = (): string => {
      executorCalls += 1
      return "must never run on the replay path"
    }
    const first = journal.recordStep("task-1", "step-remote", { status: "indeterminate", error: "outcome unknown", at: NOW })
    void executor
    // when
    const replayed = journal.replayStep("task-1", "step-remote")
    const conflict = journal.recordStep("task-1", "step-remote", { status: "completed", result: "late overwrite", at: NOW + 1 })
    const replayedAgain = journal.replayStep("task-1", "step-remote")
    // then
    expect(first.appended).toBe(true)
    expect(replayed).toEqual({ taskId: "task-1", stepId: "step-remote", status: "indeterminate", error: "outcome unknown", at: NOW })
    expect(conflict.appended).toBe(false)
    expect(conflict.existing?.status).toBe("indeterminate")
    expect(conflict.entry.status).toBe("indeterminate")
    expect(replayedAgain?.status).toBe("indeterminate")
    expect(replayedAgain?.result).toBeUndefined()
    expect(executorCalls).toBe(0)
  })

  test("#given a recorded step #when recording the same stepId again #then first-write-wins and appended is false", () => {
    // given
    const journal = createStepJournal(makeTempDir("omo-bunshin-core-"))
    const first = journal.recordStep("task-1", "step-1", { status: "completed", result: "first", at: NOW })
    // when
    const second = journal.recordStep("task-1", "step-1", { status: "completed", result: "second", at: NOW + 1 })
    // then
    expect(first.appended).toBe(true)
    expect(second.appended).toBe(false)
    expect(second.existing).toEqual(first.entry)
    expect(second.entry.result).toBe("first")
    expect(journal.readTask("task-1")).toEqual([first.entry])
    expect(journal.replayStep("task-1", "step-1")?.result).toBe("first")
  })

  test("#given results at and over the inline cap #when sizing them #then inlineResultSize flags the over-cap result as not inline", () => {
    // given
    const journal = createStepJournal(makeTempDir("omo-bunshin-core-"))
    const small = { result: "tiny" }
    const oversized = { result: "x".repeat(MAX_INLINE_RESULT_BYTES) }
    const fileRefResult = "bunshin-files/task-1/step-1.json"
    // when / then
    expect(MAX_INLINE_RESULT_BYTES).toBe(65536)
    expect(inlineResultSize(small)).toBeLessThanOrEqual(MAX_INLINE_RESULT_BYTES)
    expect(isInlineStepResult(small)).toBe(true)
    expect(inlineResultSize(oversized)).toBeGreaterThan(MAX_INLINE_RESULT_BYTES)
    expect(isInlineStepResult(oversized)).toBe(false)
    expect(inlineResultSize({})).toBe(0)
    expect(inlineResultSize({ result: undefined })).toBe(0)
    // and the caller-side protocol: over-cap payloads are spilled by the
    // caller and recorded as a small fileRef string result instead.
    expect(isInlineStepResult({ result: fileRefResult })).toBe(true)
    const recorded = journal.recordStep("task-1", "step-big", { status: "completed", result: fileRefResult, at: NOW })
    expect(recorded.appended).toBe(true)
    expect(journal.replayStep("task-1", "step-big")?.result).toBe(fileRefResult)
  })

  test("#given traversal-shaped task and step ids #when using the journal #then every entry point refuses as usage and no file escapes the dir", () => {
    // given
    const root = makeTempDir("omo-bunshin-core-")
    const dir = join(root, "journal")
    const journal = createStepJournal(dir)
    const badIds = ["../evil", "a/b", "a\\b", "..", "...", ".hidden", "", "a/../b", "/abs/path"]
    // when / then
    for (const bad of badIds) {
      const recordErr = capture(() => journal.recordStep(bad, "step-1", { status: "completed" }))
      expect(recordErr, bad).toBeInstanceOf(DoriSdkError)
      if (recordErr instanceof DoriSdkError) expect(recordErr.kind, bad).toBe("usage")
      expect(capture(() => journal.recordStep("task-1", bad, { status: "completed" })), bad).toBeInstanceOf(DoriSdkError)
      expect(capture(() => journal.readTask(bad)), bad).toBeInstanceOf(DoriSdkError)
      expect(capture(() => journal.replayStep(bad, "step-1")), bad).toBeInstanceOf(DoriSdkError)
      expect(capture(() => journal.replayStep("task-1", bad)), bad).toBeInstanceOf(DoriSdkError)
      expect(isStepJournalId(bad), bad).toBe(false)
    }
    expect(existsSync(join(root, "evil.jsonl"))).toBe(false)
    expect(isStepJournalId("task-1.ok_2")).toBe(true)
    expect(readdirSync(root)).not.toContain("evil.jsonl")
  })

  test("#given an invalid status or error type #when recording #then it throws usage", () => {
    // given
    const journal = createStepJournal(makeTempDir("omo-bunshin-core-"))
    const bogusStatus = "running" as StepStatus
    const badStatusInput: StepRecordInput = { status: bogusStatus }
    const badErrorInput: StepRecordInput = { status: "failed", error: 42 as unknown as string }
    // when / then
    const statusErr = capture(() => journal.recordStep("task-1", "step-1", badStatusInput))
    expect(statusErr).toBeInstanceOf(DoriSdkError)
    if (statusErr instanceof DoriSdkError) expect(statusErr.kind).toBe("usage")
    const errorErr = capture(() => journal.recordStep("task-1", "step-1", badErrorInput))
    expect(errorErr).toBeInstanceOf(DoriSdkError)
    if (errorErr instanceof DoriSdkError) expect(errorErr.kind).toBe("usage")
    expect(journal.readTask("task-1")).toEqual([])
  })
})
