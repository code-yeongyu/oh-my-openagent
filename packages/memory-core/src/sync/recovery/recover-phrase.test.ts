import { afterAll, expect, test } from "bun:test"
import { createRejectionCounter } from "../crypto/rejection.ts"
import { createRecoveryBridge } from "./bridge.ts"
import type { RecoveryKeyPairs } from "./derive.ts"
import { enrollPhraseRecoveryKey } from "./enroll-phrase.ts"
import { generateRecoveryPhrase, TypedPhrase } from "./phrase.ts"
import { recoverOnFreshDevice } from "./recover.ts"
import { fakeAuthenticator } from "./testing/fake-passkey.test-support.ts"
import {
  createWorld,
  freshStateDir,
  newDevice,
  RP_ID,
  removeWorldStateDirs,
  transportFor,
  verified,
} from "./testing/world.test-support.ts"

afterAll(removeWorldStateDirs)

const enrolledWorld = async () => {
  const world = await createWorld()
  let shown: ReadonlyArray<string> = []
  const bridge = createRecoveryBridge(fakeAuthenticator(world.provider), world.owner.keyring, {
    phraseSurface: {
      show: async (phrase) => {
        shown = phrase.reveal()
        return true
      },
      confirm: async (positions) => new TypedPhrase(positions.map((p) => shown[p - 1] ?? "").join(" ")),
      enter: async () => null,
    },
    phraseRandom: { phrase: () => generateRecoveryPhrase((bytes) => void bytes.fill(17)), positions: () => [1, 2, 3] },
  })
  const enrolled = await enrollPhraseRecoveryKey({
    anchor: world.anchor,
    account: world.account,
    keyring: world.owner.keyring,
    bridge,
    chain: { ...transportFor(world, world.owner), listEntriesAfter: async () => null, state: async () => null },
    rejections: createRejectionCounter(),
    pinDir: freshStateDir(),
    phraseGate: { enabled: true, serviceFloor: async () => "on", refused: () => undefined },
  })
  if (!enrolled.ok) throw new Error("expected the phrase enrollment to land")
  return { world, words: shown, credentialId: enrolled.credentialId }
}

const zeroed = (keys: RecoveryKeyPairs): boolean =>
  keys.sealPrivate.every((byte) => byte === 0) && keys.signSeed.every((byte) => byte === 0)

/**
 * Types each phrase in turn, then cancels; records why each entry was asked, how often the key list was read, every
 * derived key pair the bridge reports, and whether all of them were already zeroed when each entry was asked for.
 */
const recoverWith = async (
  world: Awaited<ReturnType<typeof enrolledWorld>>["world"],
  typed: ReadonlyArray<ReadonlyArray<string>>,
) => {
  const fresh = await newDevice()
  const entries: string[] = []
  const derived: RecoveryKeyPairs[] = []
  const zeroedAtEntry: boolean[] = []
  const bridge = createRecoveryBridge(fakeAuthenticator(world.provider), fresh.keyring, {
    onKeysDerived: (keys) => derived.push(keys),
    phraseSurface: {
      show: async () => false,
      confirm: async () => null,
      enter: async (retry) => {
        zeroedAtEntry.push(derived.every(zeroed))
        entries.push(
          retry === null ? "first" : retry.reason === "unenrolled" ? `unenrolled:${retry.attemptsLeft}` : retry.reason,
        )
        const next = typed[entries.length - 1]
        return next === undefined ? null : new TypedPhrase(next.join(" "))
      },
    },
  })
  const transport = transportFor(world, fresh)
  const reads = { listKeys: 0 }
  const outcome = await recoverOnFreshDevice({
    account: world.account,
    rpId: RP_ID,
    keyring: fresh.keyring,
    bridge,
    transport: {
      ...transport,
      listKeys: async () => {
        reads.listKeys += 1
        return transport.listKeys()
      },
    },
    rejections: createRejectionCounter(),
    stateDir: freshStateDir(),
    method: "phrase",
  })
  return { outcome, entries, fresh, reads, derived, zeroedAtEntry }
}

const joins = async (world: Awaited<ReturnType<typeof enrolledWorld>>["world"]) =>
  (await verified(world, world.owner)).received.filter((record) => record.body.kind === "recovery-join").length

const typoOf = (words: ReadonlyArray<string>) => [...words.slice(0, 23), words[0] === "zoo" ? "abandon" : "zoo"]

test("#given an enrolled phrase #when a fresh device types it #then recovery runs the unchanged anchored path and the device joins", async () => {
  const s = await enrolledWorld()
  const { outcome } = await recoverWith(s.world, [s.words])
  expect(outcome).toMatchObject({ ok: true, credentialId: s.credentialId })
  const joined = (await verified(s.world, s.world.owner)).received.find(
    (record) => record.body.kind === "recovery-join",
  )
  expect(joined?.body["credential_id"]).toBe(s.credentialId)
})

test("#given a valid phrase this account never enrolled typed every time #when attempts run out #then it was asked three times in one begin and refuses as history-incomplete without a join", async () => {
  const s = await enrolledWorld()
  const other = generateRecoveryPhrase((bytes) => void bytes.fill(99))
  const { outcome, entries, reads } = await recoverWith(s.world, Array(4).fill(other.reveal()))
  other.dispose()
  expect(outcome).toEqual({ ok: false, reason: "history-incomplete" })
  expect(entries).toEqual(["first", "unenrolled:2", "unenrolled:1"])
  expect(reads.listKeys).toBe(1)
  expect(await joins(s.world)).toBe(0)
})

test("#given a valid but unenrolled phrase then the enrolled one #when they are typed #then the same begin asks again, reads no more than a first-try recovery, and the device joins once", async () => {
  const baseline = await enrolledWorld()
  const firstTry = await recoverWith(baseline.world, [baseline.words])
  const s = await enrolledWorld()
  const other = generateRecoveryPhrase((bytes) => void bytes.fill(99))
  const { outcome, entries, reads } = await recoverWith(s.world, [other.reveal(), s.words])
  other.dispose()
  expect(outcome).toMatchObject({ ok: true, credentialId: s.credentialId })
  expect(entries).toEqual(["first", "unenrolled:2"])
  expect(reads.listKeys).toBe(firstTry.reads.listKeys)
  expect(await joins(s.world)).toBe(1)
})

test("#given two valid but unenrolled phrases #when each is refused and the phrase is asked for again #then every key derived for the refused attempts is already zeroed at each new prompt", async () => {
  const s = await enrolledWorld()
  const other = generateRecoveryPhrase((bytes) => void bytes.fill(99))
  const { outcome, entries, derived, zeroedAtEntry } = await recoverWith(s.world, [other.reveal(), other.reveal()])
  other.dispose()
  expect(outcome).toEqual({ ok: false, reason: "cancelled" })
  expect(entries).toEqual(["first", "unenrolled:2", "unenrolled:1"])
  expect(derived.length).toBe(2)
  expect(zeroedAtEntry).toEqual([true, true, true])
  expect(derived.every(zeroed)).toBe(true)
})

test("#given an unenrolled phrase, a typo, then two more unenrolled phrases #when they are typed #then the typo uses no attempt and the third unenrolled phrase refuses", async () => {
  const s = await enrolledWorld()
  const other = generateRecoveryPhrase((bytes) => void bytes.fill(99)).reveal()
  const { outcome, entries } = await recoverWith(s.world, [other, typoOf(s.words), other, other, s.words])
  expect(outcome).toEqual({ ok: false, reason: "history-incomplete" })
  expect(entries).toEqual(["first", "unenrolled:2", "checksum-mismatch", "unenrolled:1"])
  expect(await joins(s.world)).toBe(0)
})

test("#given a mistyped phrase #when it is entered #then the surface is asked again with the checksum reason and no key is derived", async () => {
  const s = await enrolledWorld()
  const typo = typoOf(s.words)
  const { outcome, entries } = await recoverWith(s.world, [typo, typo, typo])
  expect(outcome).toEqual({ ok: false, reason: "cancelled" })
  expect(entries).toEqual(["first", "checksum-mismatch", "checksum-mismatch", "checksum-mismatch"])
})

test("#given an account whose only enrolled key is a passkey #when phrase recovery is asked for #then there is no phrase key to recover with", async () => {
  const world = await createWorld()
  const { outcome } = await recoverWith(world, [[]])
  expect(outcome).toEqual({ ok: false, reason: "no-recovery-key" })
})
