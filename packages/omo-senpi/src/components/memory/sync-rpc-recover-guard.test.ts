import { afterAll, expect, test } from "bun:test"
import { removeWorldStateDirs } from "../../../../memory-core/src/sync/recovery/testing/world.test-support"
import { SyncDescriptor } from "./desktop-sync/desktopSyncPortSchema"
import {
  context,
  ENROLLED,
  enrolledWorld,
  fakeMain,
  GUARDED,
  OLDER_DESKTOP,
  recoverHarness,
  removeRecoverRoots,
} from "./sync-rpc-recover.test-support"

afterAll(() => {
  removeWorldStateDirs()
  removeRecoverRoots()
})

const features = async (rpc: Awaited<ReturnType<typeof recoverHarness>>): Promise<unknown> =>
  Object(await rpc.call("features")).features

// The descriptor main sends over the claimed private channel decides; a desktop that serves recovery without the
// in-app intent guard, or whose flag does not read exactly "enforced", gets no recover at all (#15212, design (b)).
const unguarded = [
  ["an older desktop (phraseRecover, no ceremonyIntent)", OLDER_DESKTOP],
  ["a ceremonyIntent of 1", { ...OLDER_DESKTOP, ceremonyIntent: 1 }],
  ['a ceremonyIntent of "yes"', { ...OLDER_DESKTOP, ceremonyIntent: "yes" }],
  ["a ceremonyIntent of true", { ...OLDER_DESKTOP, ceremonyIntent: true }],
  ['a ceremonyIntent of "ENFORCED"', { ...OLDER_DESKTOP, ceremonyIntent: "ENFORCED" }],
  ['"enforced" without phraseRecover', { ceremonyIntent: "enforced" }],
] as const

for (const [label, flags] of unguarded)
  test(`#given ${label} #when features, recover and status are asked #then recover is absent and refused surface-unavailable before any bridge request, and sync still answers`, async () => {
    const rpc = await recoverHarness({
      world: await enrolledWorld(),
      flags,
      main: (d) => fakeMain(d, [ENROLLED.join(" ")]),
    })
    expect(await features(rpc)).toEqual(expect.arrayContaining(["enable-method", "acknowledge", "disable"]))
    expect(await features(rpc)).not.toContain("recover")
    const before = rpc.operations()
    expect(await rpc.call("recover", { method: "phrase" })).toEqual({
      kind: "recover_refused",
      code: "surface-unavailable",
    })
    expect(rpc.operations()).toBe(before)
    expect(rpc.frames).toEqual([])
    expect(rpc.gate.state).toEqual({ account: false, device: false })
    const status = Object(await rpc.call("status"))
    expect(status.kind).toBeUndefined()
    expect(status.recovery).toBeUndefined()
  })

test("#given a garbled ceremonyIntent #when the private channel's descriptor schema parses it #then the descriptor still parses and the flag reads as absent", () => {
  const base = {
    genesis: "supported",
    rpId: null,
    userName: null,
    serviceOrigin: "https://unused.invalid",
    accountId: "a",
    serviceDeviceId: "d",
    syncPrincipalId: "p",
    generation: "g",
    incarnation: "i",
    publicKeys: { signing: "s", sealing: "e" },
  }
  for (const garbled of [1, "yes", true, null, { value: "enforced" }])
    expect(SyncDescriptor.parse({ ...base, ceremonyIntent: garbled }).ceremonyIntent).toBeUndefined()
  expect(SyncDescriptor.parse(base).ceremonyIntent).toBeUndefined()
  expect(SyncDescriptor.parse({ ...base, ceremonyIntent: "enforced" }).ceremonyIntent).toBe("enforced")
})

test("#given the guarded desktop descriptor #when features and recover are asked #then recover is listed and the device recovers with sync on", async () => {
  const rpc = await recoverHarness({
    world: await enrolledWorld(),
    flags: GUARDED,
    main: (d) => fakeMain(d, [ENROLLED.join(" ")]),
  })
  expect(await features(rpc)).toContain("recover")
  expect(await rpc.call("recover", { method: "phrase" })).toEqual({ kind: "recovered", sync: "on" })
  expect(rpc.resumes()).toBe(1)
})

test("#given a call with no RPC context or a disconnected one #when recover is asked #then it is refused as untrusted before any account read or bridge request", async () => {
  const rpc = await recoverHarness({ world: await enrolledWorld(), main: (d) => fakeMain(d, [ENROLLED.join(" ")]) })
  const untrusted = { kind: "unavailable", reason: "A live trusted connection is required." }
  expect(await rpc.callWithoutContext("recover", { method: "phrase" })).toEqual(untrusted)
  const gone = new AbortController()
  gone.abort()
  expect(
    await rpc.call("recover", { method: "phrase" }, { ...context("desktop"), disconnectSignal: gone.signal }),
  ).toEqual(untrusted)
  expect(rpc.operations()).toBe(0)
  expect(rpc.frames).toEqual([])
  expect(rpc.gate.state).toEqual({ account: false, device: false })
})
