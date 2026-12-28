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
  options: { readonly deviceService?: DeviceServiceHandoff; readonly store?: CredentialStore } = {},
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

  test("a device the device service already holds refuses a new device even with an empty store", async () => {
    const session = await sessionWith(null)
    const refused = refuseSecondMachineDevice(
      session,
      service({ kind: "held", device: { id: "dev-desktop", name: "OmO Desktop on Studio" } }),
    )
    await expect(refused).rejects.toBeInstanceOf(MachineHeldByDeviceService)
    await expect(refused).rejects.toThrow("OmO Desktop on Studio")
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
      service({ kind: "held", device: { id: "dev-desktop", name: "OmO Desktop on Studio" } }),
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
  test("an unreadable stored sign-in refuses with one recovery, chosen by what the device service holds", async () => {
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
    const steps =
      "To start over, remove this computer's device on the Devices page if it is still listed, then run omo account forget, then sign in again. omo account forget ends this computer's local sign-in and has its device service forget the device, without signing the device out on the OmO service."
    const absentMessage = `omo could not read this computer's stored OmO sign-in, so it did not register another device. ${steps}`
    await expect(refuseSecondMachineDevice(session, service(absent))).rejects.toMatchObject({
      constructor: MachineCredentialUnreadable,
      message: absentMessage,
    })
    await expect(refuseSecondMachineDevice(session, undefined)).rejects.toMatchObject({ message: absentMessage })
    await expect(
      refuseSecondMachineDevice(
        session,
        service({ kind: "held", device: { id: "dev-desktop", name: "OmO Desktop on Studio" } }),
      ),
    ).rejects.toMatchObject({
      constructor: MachineHeldByDeviceService,
      message:
        "The device service holds OmO Desktop on Studio, but omo has no usable sign-in. Restore access to the existing sign-in or share it from the signed-in OmO desktop app. To start over instead, remove this device on the Devices page, run omo account forget, then sign in again. This signs out the local service and desktop app and creates a new device; its relay address may change.",
    })
    const unknownRefusal = refuseSecondMachineDevice(session, service({ kind: "unknown", reason: "timed_out" }))
    await expect(unknownRefusal).rejects.toBeInstanceOf(MachineAlreadySignedIn)
    await expect(unknownRefusal).rejects.toThrow("is installed but did not answer (timed_out)")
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
    const adopted: Credentials = { ...stored, device: { id: "dev-adopted", name: "Adopted Desktop" } }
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
    const session = await sessionWith(null, undefined, { store, deviceService: watched })
    const refused = refuseSecondMachineDevice(session, watched, { startOver: true })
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
    const session = await sessionWith(null, undefined, { store, deviceService: watched })
    await expect(refuseSecondMachineDevice(session, watched, { startOver: true })).rejects.toBeInstanceOf(
      MachineCredentialUnreadable,
    )
    expect(cleared).toBe(false)
    expect(forgotten).toEqual([])
  })

  test("with the device service holding the device, start-over refuses with its own code and forgets nothing", async () => {
    const forgotten: string[] = []
    const held: DeviceServiceHandoff = {
      ...service({ kind: "held", device: { id: "dev-desktop", name: "OmO Desktop on Studio" } }),
      forget: async () => void forgotten.push("device-service"),
    }
    const session = await sessionWith({ ...stored, refreshState: "uncertain" }, undefined, { deviceService: held })
    const refused = refuseSecondMachineDevice(session, held, { startOver: true })
    await expect(refused).rejects.toBeInstanceOf(MachineHeldByDeviceService)
    expect(forgotten).toEqual([])
    await expect(session.accessSnapshot()).rejects.toMatchObject({ code: "refresh_recovery_expired" })
  })

  test("a usable sign-in is never started over: it refuses as already signed in and stays stored", async () => {
    const session = await sessionWith(stored)
    const refused = refuseSecondMachineDevice(session, service(absent), { startOver: true })
    await expect(refused).rejects.toBeInstanceOf(MachineAlreadySignedIn)
    expect((await session.accessSnapshot())?.device.id).toBe("dev-machine")
  })

  test("without start-over an uncertain item still refuses with the terminal steps, as before", async () => {
    const session = await sessionWith({ ...stored, refreshState: "uncertain" })
    await expect(refuseSecondMachineDevice(session, service(absent))).rejects.toBeInstanceOf(MachineAlreadySignedIn)
  })
})
