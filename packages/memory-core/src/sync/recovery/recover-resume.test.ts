// #15423: a device left `joined-read-only` re-runs recovery on itself. It is a member of the account by then, so the
// D12 guard alone would refuse it as `already-member` forever; with its write hold on disk the run completes only the
// remaining rotation (no second join) and releases the hold, and only with the recovery key the hold names.

import { afterAll, describe, expect, test } from "bun:test"
import { createRejectionCounter } from "../crypto/rejection.ts"
import { createRecoveryBridge, recoverOnFreshDevice } from "./index.ts"
import type { RecoveryTransport } from "./ports.ts"
import { fakeAuthenticator } from "./testing/fake-passkey.test-support.ts"
import {
  createWorld,
  type Device,
  enrollAnother,
  freshStateDir,
  newDevice,
  RP_ID,
  removeWorldStateDirs,
  transportFor,
  verified,
  type World,
} from "./testing/world.test-support.ts"
import { loadWriteHold } from "./write-hold.ts"

afterAll(removeWorldStateDirs)

const recover = (
  world: World,
  device: Device,
  stateDir: string,
  options: { readonly transport?: RecoveryTransport; readonly credential?: string } = {},
) =>
  recoverOnFreshDevice({
    account: world.account,
    rpId: RP_ID,
    keyring: device.keyring,
    bridge: createRecoveryBridge(
      fakeAuthenticator(
        world.provider,
        options.credential === undefined ? {} : { choose: () => options.credential ?? null },
      ),
      device.keyring,
    ),
    transport: options.transport ?? transportFor(world, device),
    rejections: createRejectionCounter(),
    stateDir,
  })

const joins = async (world: World, reader: Device): Promise<number> =>
  (await verified(world, reader)).received.filter((record) => record.body.kind === "recovery-join").length

describe("a held device finishes its own recovery (#15423)", () => {
  test("re-running recovery on the held device rotates without a second join and releases the hold", async () => {
    const world = await createWorld()
    const device = await newDevice()
    const stateDir = freshStateDir()
    world.server.refuseRotations = true
    expect(await recover(world, device, stateDir)).toMatchObject({ ok: true, state: "joined-read-only" })
    world.server.refuseRotations = false
    expect(await recover(world, device, stateDir)).toMatchObject({ ok: true, state: "recovered", epoch: 2 })
    expect(await loadWriteHold(stateDir, world.account)).toEqual({ held: false })
    const state = await verified(world, device)
    expect(await joins(world, device)).toBe(1)
    expect([...(state.authority?.members.keys() ?? [])]).toEqual([device.principal.id])
  })

  test("a crash after the join landed, before the pin, is finished by the next run on the same device", async () => {
    const world = await createWorld()
    const device = await newDevice()
    const stateDir = freshStateDir()
    const base = transportFor(world, device)
    const crashing: RecoveryTransport = {
      ...base,
      recoveryJoin: async (request) => {
        await base.recoveryJoin(request)
        throw new Error("the process died after the join landed")
      },
    }
    await expect(recover(world, device, stateDir, { transport: crashing })).rejects.toThrow("the process died")
    expect(await recover(world, device, stateDir)).toMatchObject({ ok: true, state: "recovered", epoch: 2 })
    expect(await loadWriteHold(stateDir, world.account)).toEqual({ held: false })
    expect(await joins(world, device)).toBe(1)
  })

  test("a re-run with a recovery key other than the one the hold names is refused and the device stays held", async () => {
    const world = await createWorld()
    const enrolled = await enrollAnother(world)
    if (!enrolled.ok) throw new Error("fixture enrollment failed")
    const other = world.provider.credentials.find((credential) => credential.id !== world.firstKey)?.id
    const device = await newDevice()
    const stateDir = freshStateDir()
    world.server.refuseRotations = true
    expect(await recover(world, device, stateDir, { credential: world.firstKey })).toMatchObject({
      state: "joined-read-only",
    })
    world.server.refuseRotations = false
    const before = world.server.chain(world.account).length
    expect(await recover(world, device, stateDir, { credential: other })).toEqual({ ok: false, reason: "key-mismatch" })
    expect(world.server.chain(world.account).length).toBe(before)
    expect(await loadWriteHold(stateDir, world.account)).toEqual({ held: true, credentialId: world.firstKey })
  })
})
