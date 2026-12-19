import { describe, expect, test } from "bun:test"
import { type CredentialStore, InvalidCredentialState, KeychainLockedError } from "./keystore"
import {
  MachineAlreadySignedIn,
  MachineCredentialUnreadable,
  MachineHeldByDeviceService,
  refuseSecondMachineDevice,
} from "./machine-device"
import type { Credentials } from "./protocol"
import { createSession, type DeviceServiceHandoff, type MachineDeviceState } from "./session"
import { fakeApi, grant, memorySecrets, privateKeys, refusal, temporaryHome } from "./test-support"

// #6503: a device is the physical machine, and the machine's one device service holds it. `omo login` must never mint
// a second account device for a machine that already has one, whether the CLI's own store or the device service holds it.

const stored: Credentials = {
  ...grant,
  ...privateKeys,
  accountId: "acct_42",
  device: { id: "dev-machine", name: "Studio Mac" },
}

function memoryStore(initial: Credentials | null): CredentialStore {
  let value = initial
  return {
    read: async () => value,
    readAuthoritative: async () => value,
    write: async (next) => {
      value = next
    },
    clear: async () => {
      value = null
    },
  }
}

const service = (state: MachineDeviceState): DeviceServiceHandoff => ({
  adopt: async () => undefined,
  forget: async () => undefined,
  machineDevice: async () => state,
})
const absent: MachineDeviceState = { kind: "absent" }

async function sessionWith(
  initial: Credentials | null,
  api = fakeApi(() => new Response(null, { status: 204 })),
  options: {
    readonly deviceService?: DeviceServiceHandoff
    readonly store?: CredentialStore
  } = {},
) {
  return createSession({
    api,
    store: options.store ?? memoryStore(initial),
    home: await temporaryHome(),
    beforeKeysDiscarded: async () => undefined,
    ...(options.deviceService === undefined ? {} : { deviceService: options.deviceService }),
  })
}

describe("omo login reuses this machine's device instead of registering another", () => {
  test("a usable stored sign-in refuses a new device and names the machine's device", async () => {
    const session = await sessionWith(stored)
    const refused = refuseSecondMachineDevice(session, service(absent))
    await expect(refused).rejects.toBeInstanceOf(MachineAlreadySignedIn)
    await expect(refused).rejects.toThrow("Studio Mac")
  })

  test("a device service held without a CLI credential allows re-authentication repair", async () => {
    const session = await sessionWith(null)
    await expect(
      refuseSecondMachineDevice(
        session,
        service({ kind: "held", device: { id: "dev-desktop", name: "OmO Desktop on Studio" } }),
      ),
    ).resolves.toEqual({ id: "dev-desktop", name: "OmO Desktop on Studio" })
  })

  test("a device service that exists but cannot be read is not absence", async () => {
    const refused = refuseSecondMachineDevice(
      await sessionWith(null),
      service({ kind: "unknown", reason: "timed_out" }),
    )
    await expect(refused).rejects.toBeInstanceOf(MachineAlreadySignedIn)
  })

  // The real refresh path throws refresh_recovery_expired for a stored refreshState "uncertain". Forget would also end a
  // device the device service holds, so the recovery follows that state: the desktop share leads when one is held.
  test("an uncertain refresh leads with the desktop share when the device service holds the device", async () => {
    const session = await sessionWith({ ...stored, refreshState: "uncertain" })
    const absentRefusal = refuseSecondMachineDevice(session, service(absent))
    await expect(absentRefusal).rejects.toMatchObject({
      constructor: MachineAlreadySignedIn,
      message:
        "This computer's OmO sign-in has a refresh whose outcome is unknown. omo kept its credential and keys and did not register another device. To start over, remove this computer's device on the Devices page if it is still listed, then run omo account forget, then sign in again. omo account forget ends this computer's local sign-in and has its device service forget the device, without signing the device out on the OmO service.",
    })
    const heldRefusal = refuseSecondMachineDevice(
      session,
      service({
        kind: "held",
        device: { id: "dev-desktop", name: "OmO Desktop on Studio" },
      }),
    )
    // The non-destructive share leads; the start-over steps are only its fallback, with what they also end.
    const heldMessage = await heldRefusal.then(
      () => "",
      (error: unknown) => (error instanceof MachineAlreadySignedIn ? error.message : ""),
    )
    expect(heldMessage).toContain("OmO Desktop on Studio")
    expect(heldMessage.indexOf("share it with omo")).toBeGreaterThan(-1)
    expect(heldMessage.indexOf("share it with omo")).toBeLessThan(heldMessage.indexOf("omo account forget"))
    expect(heldMessage).toContain("so these steps also sign out the device service")
    const unknownRefusal = refuseSecondMachineDevice(session, service({ kind: "unknown", reason: "timed_out" }))
    await expect(unknownRefusal).rejects.toThrow("is installed but did not answer (timed_out)")
    await expect(unknownRefusal).rejects.not.toThrow("forget")
  })

  // A locked or unreadable credential store is not "nothing stored": its item may be this machine's device, so neither
  // registers another one (#13265 design gate: the service refuses a second device per machine, or keeps two live ones
  // for a row enrolled before machine binding). There is no --new-device escape.
  test("a locked store blocks a new device and names the unlock", async () => {
    const locked = new KeychainLockedError("locked")
    const store: CredentialStore = {
      read: async () => {
        throw locked
      },
      readAuthoritative: async () => {
        throw locked
      },
      write: async () => {
        throw new Error("nothing may be written")
      },
      clear: async () => {
        throw new Error("nothing may be cleared")
      },
    }
    const session = createSession({
      api: fakeApi(() => new Response(null, { status: 204 })),
      store,
      home: await temporaryHome(),
      beforeKeysDiscarded: async () => undefined,
    })
    const refused = refuseSecondMachineDevice(session, service(absent))
    await expect(refused).rejects.toBeInstanceOf(MachineCredentialUnreadable)
    await expect(refused).rejects.toThrow("Unlock the credential store, then sign in again.")
    await expect(refused).rejects.not.toThrow("--new-device")
  })

  // #13265 design gate (A1, A2 corrected, D1): the error comes from the REAL parse path, so the refusal is checked
  // against the message production builds, and the whole rendered text is asserted: the store's own recovery sentence
  // must not leak into it.
  test("an unreadable stored sign-in is treated as signed out so re-authentication can repair it", async () => {
    const secrets = memorySecrets()
    const store = secrets.store("https://api.omo.dev")
    await store.write(stored)
    for (const key of secrets.values.keys()) secrets.values.set(key, "{ damaged")
    await expect(store.read()).rejects.toBeInstanceOf(InvalidCredentialState)
    const session = createSession({
      api: fakeApi(() => new Response(null, { status: 204 })),
      store,
      home: await temporaryHome(),
      beforeKeysDiscarded: async () => undefined,
    })
    await expect(refuseSecondMachineDevice(session, service(absent))).resolves.toBeUndefined()
    await expect(
      refuseSecondMachineDevice(session, service({ kind: "held", device: { id: "dev", name: "Desktop" } })),
    ).resolves.toEqual({ id: "dev", name: "Desktop" })
  })

  test("a machine with no device anywhere may enroll", async () => {
    await expect(refuseSecondMachineDevice(await sessionWith(null), service(absent))).resolves.toBeUndefined()
    await expect(refuseSecondMachineDevice(await sessionWith(null), undefined)).resolves.toBeUndefined()
  })

  test("a stored sign-in the service has revoked no longer counts, so the machine may enroll again", async () => {
    const api = fakeApi(() => refusal("device_revoked", undefined, 401))
    const session = await sessionWith({ ...stored, accessTokenExpiresAt: "2000-01-01T00:00:00.000Z" }, api)
    await expect(refuseSecondMachineDevice(session, service(absent))).resolves.toBeUndefined()
  })
})

// #13858: a held uncertain refresh had no way forward but a terminal `omo account forget`, which an app acting for the
// owner must never run unasked. `startOver` is that owner-confirmed step, and it never signs another app out.
describe("start over a held uncertain sign-in (#13858)", () => {
  test("with no device service holding the device, start-over forgets only the local uncertain item and never calls deviceService.forget()", async () => {
    const forgotten: string[] = []
    const watched: DeviceServiceHandoff = {
      ...service(absent),
      forget: async () => void forgotten.push("device-service"),
    }
    const session = await sessionWith({ ...stored, refreshState: "uncertain" }, undefined, { deviceService: watched })
    await refuseSecondMachineDevice(session, watched, { startOver: true })
    expect(forgotten).toEqual([])
    expect(await session.accessSnapshot().catch(() => "still held")).toBeNull()
  })

  test("if another writer replaces the uncertain item with a usable credential before the lock is acquired, start-over refuses without wiping it or calling deviceService.forget()", async () => {
    const store = memoryStore({ ...stored, refreshState: "uncertain" })
    const adopted: Credentials = {
      ...stored,
      device: { id: "dev-adopted", name: "Adopted Desktop" },
    }
    const forgotten: string[] = []
    const watched: DeviceServiceHandoff = {
      adopt: async () => undefined,
      forget: async () => void forgotten.push("device-service"),
      machineDevice: async () => {
        // Simulate a concurrent `omo account adopt` landing after accessSnapshot() saw uncertain.
        await store.write(adopted)
        return absent
      },
    }
    const session = await sessionWith(null, undefined, {
      store,
      deviceService: watched,
    })
    const refused = refuseSecondMachineDevice(session, watched, {
      startOver: true,
    })
    await expect(refused).rejects.toBeInstanceOf(MachineAlreadySignedIn)
    await expect(refused).rejects.toThrow("Adopted Desktop")
    expect(forgotten).toEqual([])
    expect((await store.read())?.device.id).toBe("dev-adopted")
  })

  test("if the uncertain item becomes unreadable before the lock is acquired, start-over refuses without clearing it or calling deviceService.forget()", async () => {
    let unreadable = false
    let cleared = false
    const inner = memoryStore({ ...stored, refreshState: "uncertain" })
    const store: CredentialStore = {
      read: () => (unreadable ? Promise.reject(new InvalidCredentialState("corrupt")) : inner.read()),
      readAuthoritative: () =>
        unreadable ? Promise.reject(new InvalidCredentialState("corrupt")) : inner.readAuthoritative(),
      write: (next) => inner.write(next),
      clear: async () => {
        cleared = true
        await inner.clear()
      },
    }
    const forgotten: string[] = []
    const watched: DeviceServiceHandoff = {
      adopt: async () => undefined,
      forget: async () => void forgotten.push("device-service"),
      machineDevice: async () => {
        unreadable = true
        return absent
      },
    }
    const session = await sessionWith(null, undefined, {
      store,
      deviceService: watched,
    })
    await expect(refuseSecondMachineDevice(session, watched, { startOver: true })).rejects.toBeInstanceOf(
      MachineCredentialUnreadable,
    )
    expect(cleared).toBe(false)
    expect(forgotten).toEqual([])
  })

  test("with the device service holding the device, start-over refuses with its own code and forgets nothing", async () => {
    const forgotten: string[] = []
    const held: DeviceServiceHandoff = {
      ...service({
        kind: "held",
        device: { id: "dev-desktop", name: "OmO Desktop on Studio" },
      }),
      forget: async () => void forgotten.push("device-service"),
    }
    const session = await sessionWith({ ...stored, refreshState: "uncertain" }, undefined, { deviceService: held })
    const refused = refuseSecondMachineDevice(session, held, {
      startOver: true,
    })
    await expect(refused).rejects.toBeInstanceOf(MachineHeldByDeviceService)
    expect(forgotten).toEqual([])
    await expect(session.accessSnapshot()).rejects.toMatchObject({
      code: "refresh_recovery_expired",
    })
  })

  test("a usable sign-in is never started over: it refuses as already signed in and stays stored", async () => {
    const session = await sessionWith(stored)
    const refused = refuseSecondMachineDevice(session, service(absent), {
      startOver: true,
    })
    await expect(refused).rejects.toBeInstanceOf(MachineAlreadySignedIn)
    expect((await session.accessSnapshot())?.device.id).toBe("dev-machine")
  })

  test("without start-over an uncertain item still refuses with the terminal steps, as before", async () => {
    const session = await sessionWith({ ...stored, refreshState: "uncertain" })
    await expect(refuseSecondMachineDevice(session, service(absent))).rejects.toBeInstanceOf(MachineAlreadySignedIn)
  })
})

describe("single machine-device truth table for split-brain repair", () => {
  test("missing or unreadable CLI credential is repairable only with a readable held device", async () => {
    const unreadable = memorySecrets()
    const unreadableStore = unreadable.store("https://api.omo.dev")
    await unreadableStore.write(stored)
    for (const key of unreadable.values.keys()) unreadable.values.set(key, "{ damaged")
    const cases = [
      { label: "missing+absent", session: await sessionWith(null), state: absent, result: undefined },
      {
        label: "missing+held",
        session: await sessionWith(null),
        state: { kind: "held" as const, device: { id: "dev-held", name: "Held" } },
        result: { id: "dev-held", name: "Held" },
      },
      {
        label: "missing+unknown",
        session: await sessionWith(null),
        state: { kind: "unknown" as const, reason: "offline" },
        error: true,
      },
      {
        label: "unreadable+absent",
        session: createSession({
          api: fakeApi(() => new Response(null, { status: 204 })),
          store: unreadableStore,
          home: await temporaryHome(),
          beforeKeysDiscarded: async () => undefined,
        }),
        state: absent,
        result: undefined,
      },
    ]
    for (const item of cases) {
      const outcome = refuseSecondMachineDevice(item.session, service(item.state))
      if (item.error) await expect(outcome).rejects.toBeInstanceOf(MachineAlreadySignedIn)
      else await expect(outcome).resolves.toEqual(item.result)
    }
    await expect(
      refuseSecondMachineDevice(
        createSession({
          api: fakeApi(() => new Response(null, { status: 204 })),
          store: unreadableStore,
          home: await temporaryHome(),
          beforeKeysDiscarded: async () => undefined,
        }),
        service({ kind: "unknown", reason: "offline" }),
      ),
    ).rejects.toBeInstanceOf(MachineCredentialUnreadable)
  })
})
