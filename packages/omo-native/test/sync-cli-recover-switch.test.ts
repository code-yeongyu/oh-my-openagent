import { afterAll, expect, test } from "bun:test"
import { disableSync, isDeviceSyncOff } from "../../memory-core/src/sync/account/device-switch"
import { createPairingHttp } from "../../memory-core/src/sync/account/pairing-http"
import {
  freshStateDir,
  removeWorldStateDirs,
  verified,
} from "../../memory-core/src/sync/recovery/testing/world.test-support"
import { loadWriteHold } from "../../memory-core/src/sync/recovery/write-hold"
import { OFFLINE, words, ENROLLED, typing, consentService, runRecover } from "./sync-cli-recover.test-support"

afterAll(removeWorldStateDirs)

test("#given a service that gates reads on the device switch #when the enrolled phrase recovers the device #then both switches are on, the off mark is gone and a pull answers 200", async () => {
  const service = consentService()
  const pinDir = freshStateDir()
  const account = "acct-recovery"
  await disableSync({
    account,
    serviceDeviceId: "svc-fresh",
    pinDir,
    pairing: { ...createPairingHttp(OFFLINE), disableDeviceSync: async () => ({ ok: true }) },
  })
  expect(service.pull()).toBe(403)
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open }, { pairing: service.pairing, pinDir })
  expect(r.exit).toBe(0)
  expect(r.out).toContain("Your memory is recovered on this device and memory sync is on.")
  expect(service.state).toEqual({ account: true, device: true })
  expect(await isDeviceSyncOff(pinDir, account, "svc-fresh")).toBe(false)
  expect(service.pull()).toBe(200)
})

test("#given recovery succeeds but the device switch call fails #when omo sync recover runs #then it is still recovered, never says sync is on, names the cause and omo sync enable, and exits 1", async () => {
  const service = consentService(true)
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open }, { pairing: service.pairing })
  expect(r.exit).toBe(1)
  expect(r.out).toEqual([])
  expect(r.err.join("\n")).toContain(
    "Your memory is recovered on this device, but memory sync could not be turned on (",
  )
  expect(r.err.join("\n")).toContain("`omo sync enable`")
  expect(service.pull()).toBe(403)
})

test("#given a device that already syncs this account #when omo sync recover runs #then it refuses already-member, points at omo sync enable, exits 1 and touches neither switch", async () => {
  const service = consentService()
  const terminal = typing([ENROLLED.join(" ")])
  const r = await runRecover({ terminal: terminal.open }, { pairing: service.pairing, member: true })
  expect(r.exit).toBe(1)
  expect(r.out).toEqual([])
  expect(r.err.join("\n")).toContain("`omo sync enable`")
  expect(service.state).toEqual({ account: false, device: false })
  const joined = (await verified(r.world, r.world.owner)).received.some(
    (record) => record.body.kind === "recovery-join",
  )
  expect(joined).toBe(false)
})

test("#given a device that joined read-only #when omo sync recover runs again on it #then it finishes the rotation, releases the hold and turns both switches on (#15423)", async () => {
  const service = consentService()
  const held = await runRecover(
    { terminal: typing([ENROLLED.join(" ")]).open },
    { chain: { appendKeys: async () => ({ ok: false, reason: "refused" }) }, pairing: service.pairing },
  )
  expect(await loadWriteHold(held.pinDir, held.world.account)).toMatchObject({ held: true })
  const again = await runRecover(
    { terminal: typing([ENROLLED.join(" ")]).open },
    { again: { world: held.world, device: held.device }, pinDir: held.pinDir, pairing: service.pairing },
  )
  expect([again.exit, again.err]).toEqual([0, []])
  expect(again.out).toContain("Your memory is recovered on this device and memory sync is on.")
  expect(service.state).toEqual({ account: true, device: true })
  expect(await loadWriteHold(held.pinDir, held.world.account)).toEqual({ held: false })
})

test("#given a phrase that does not match #when omo sync recover refuses #then neither switch was touched", async () => {
  const service = consentService()
  const terminal = typing([words(99).join(" ")])
  const r = await runRecover({ terminal: terminal.open }, { pairing: service.pairing })
  expect(r.exit).toBe(1)
  expect(service.state).toEqual({ account: false, device: false })
})
