import { describe, expect, test } from "bun:test"

import type { Credentials } from "@oh-my-opencode/account-core"
import { SessionEnded } from "@oh-my-opencode/account-core/session"
import type { CustodyLog } from "@oh-my-opencode/account-core/calls/custody-log"
import { assembleOmoSdk } from "../assembly"

// account.adopt on the root (security design 5.3, slice A1d): the core's refusals reach the caller as the typed errors
// omo account adopt exits with (invalid 2 -> invalid_arguments, conflict 3 -> already_signed_in); an injected port's
// device service receives the keys; and an unwritable custody log still adopts, with the audit note.

const INCOMING = {
  device: { id: "dev-new", name: "new-laptop" },
  accessToken: "access",
  accessTokenExpiresAt: "2026-12-31T00:00:00.000Z",
  refreshToken: "refresh",
  signingPrivateKey: "signing",
  sealingPrivateKey: "sealing",
}
const CURRENT = { ...INCOMING, device: { id: "dev-old", name: "old-laptop" } } as Credentials
const stream = (text: string): ReadableStream<Uint8Array> => new Blob([text]).stream()
const RECORDED: CustodyLog = {
  begin: async () => ({ recorded: true, end: async () => true }),
  refused: async () => true,
}

function adoptRoot(
  options: { readonly current?: Credentials; readonly custody?: CustodyLog; readonly ended?: boolean } = {},
) {
  const events: string[] = []
  const sdk = assembleOmoSdk(
    {
      principal: { kind: "person", uid: 501 },
      env: { OMO_SERVICE_API_URL: "https://accounts.example.test" },
      cwd: "/work",
      ports: {
        desktopLaunch: () => false,
        custody: options.custody ?? RECORDED,
        accountAdopt: {
          session: {
            update: async <T>(change: (current: Credentials | null) => Promise<T>): Promise<T> =>
              change(options.current ?? null),
            discard: async (_current, reason) => void events.push("discard " + reason),
            clearSignedOutMarker: async () => void events.push("clear marker"),
            accessSnapshot: async () => {
              throw new SessionEnded("ended", true, "device_revoked")
            },
          },
          store: { write: async (value) => void events.push("write " + value.device.id) },
          deviceService: {
            adopt: async (value, renew) => {
              if (options.ended === true) await renew?.().catch(() => null)
              else events.push("device service " + value.device.id)
            },
          },
        },
      },
    },
    {},
  )
  return { sdk, events }
}

describe("account.adopt on the root", () => {
  test("#given a handle that holds no credential #then it answers invalid_arguments on the credential field and writes nothing", async () => {
    const { sdk, events } = adoptRoot()
    expect(await sdk.account.adopt({ credential: stream("not a credential") })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details: { field: "credential", reason: "invalid_credential" } },
    })
    expect(events).toEqual([])
  })

  test("#given another device signed in and no replace #then it answers already_signed_in naming that device and writes nothing", async () => {
    const { sdk, events } = adoptRoot({ current: CURRENT })
    expect(await sdk.account.adopt({ credential: stream(JSON.stringify(INCOMING)) })).toMatchObject({
      kind: "error",
      error: {
        code: "already_signed_in",
        details: { reason: "other_device", device: { id: "dev-old", name: "old-laptop" } },
      },
    })
    expect(events).toEqual([])
  })

  test("#given the account ended the handed-over session #then it answers session_ended, not ok (#16675)", async () => {
    const { sdk } = adoptRoot({ ended: true })
    expect(await sdk.account.adopt({ credential: stream(JSON.stringify(INCOMING)) })).toMatchObject({
      kind: "error",
      error: { code: "session_ended", details: { code: "device_revoked" } },
    })
  })

  test("#given another device signed in and replace #then the old device is discarded, the new one written, and the injected device service gets the keys", async () => {
    const { sdk, events } = adoptRoot({ current: CURRENT })
    expect(await sdk.account.adopt({ credential: stream(JSON.stringify(INCOMING)), replace: true })).toMatchObject({
      kind: "ok",
      value: { device: { id: "dev-new", name: "new-laptop" } },
    })
    expect(events).toEqual(["discard replaced", "write dev-new", "clear marker", "device service dev-new"])
  })

  test("#given a custody log that cannot be written #then the sign-in is still adopted and the answer carries audit_unavailable", async () => {
    const unwritable: CustodyLog = {
      begin: async () => ({ recorded: false, end: async () => false }),
      refused: async () => false,
    }
    const { sdk } = adoptRoot({ custody: unwritable })
    expect(await sdk.account.adopt({ credential: stream(JSON.stringify(INCOMING)) })).toMatchObject({
      kind: "ok",
      value: { device: { id: "dev-new" }, audit_unavailable: true },
    })
  })
})
