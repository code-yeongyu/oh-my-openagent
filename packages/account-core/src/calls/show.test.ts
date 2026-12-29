import { describe, expect, test } from "bun:test"
import { accountShow } from "./show"
import type { CredentialStore } from "../keystore"
import type { Credentials } from "../protocol"
import type { MachineDeviceState } from "../session"

const credentials: Credentials = {
  accessToken: "access",
  accessTokenExpiresAt: "2999-01-01T00:00:00.000Z",
  refreshToken: "refresh",
  signingPrivateKey: "signing",
  sealingPrivateKey: "sealing",
  device: { id: "cli-device", name: "CLI" },
}

const store = (value: Credentials | null): CredentialStore => ({
  read: async () => value,
  readAuthoritative: async () => value,
  write: async () => undefined,
  clear: async () => undefined,
})

describe("account.show and login use the same machine decision", () => {
  test("a held device with no CLI credential reports its exact id, not a usable session", async () => {
    const held: MachineDeviceState = { kind: "held", device: { id: "held-device", name: "Desktop" } }
    const result = await accountShow(
      {
        api: "https://api.omo.dev",
        store: store(null),
        machineDevice: async () => held,
        syncState: async () => "not_joined",
      },
      {},
    )
    expect(result).toEqual({
      kind: "ok",
      value: {
        signedIn: false,
        heldDevice: { id: "held-device", name: "Desktop" },
      },
    })
  })

  test("a usable CLI credential remains signed in even when the device service is absent", async () => {
    const result = await accountShow(
      {
        api: "https://api.omo.dev",
        store: store(credentials),
        machineDevice: async () => {
          throw new Error("a usable credential needs no socket probe")
        },
        syncState: async () => "not_joined",
      },
      {},
    )
    expect(result.kind).toBe("ok")
    if (result.kind === "ok") expect(result.value).toMatchObject({ signedIn: true, device: credentials.device })
  })
})
