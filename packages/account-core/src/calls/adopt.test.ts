import { describe, expect, test } from "bun:test"

import type { Credentials } from "../protocol"
import { type AdoptDependencies, accountAdopt } from "./adopt"
import type { CustodyLog } from "./custody-log"
import { SessionEnded } from "../session"

// account.adopt (security design 5.3, slice A1d): a sign-in handed over by the desktop app, read once from a handle the
// caller opened, under today's rules (the CLI's `omo account adopt`): a different device already signed in is a conflict
// unless replace; a current credential of the same device with a later expiry is kept. The answer names the device and
// the storage and nothing else; no secret reaches it, a refusal or the custody log.

const credential = (device: string, expiresAt: string, extra: Partial<Credentials> = {}): Credentials =>
  ({
    accessToken: `access-canary-${device}`,
    accessTokenExpiresAt: expiresAt,
    refreshToken: `refresh-canary-${device}`,
    device: { id: device, name: `${device}-name` },
    signingPrivateKey: `signing-canary-${device}`,
    sealingPrivateKey: `sealing-canary-${device}`,
    ...extra,
  }) as Credentials

type World = {
  readonly deps: AdoptDependencies
  readonly calls: string[]
  readonly records: string[]
  readonly written: Credentials[]
  readonly handedToService: Credentials[]
  readonly reads: () => number
}

function world(stored: Credentials | null, input: string, options: { readonly storage?: "omo" | "login" } = {}): World {
  const calls: string[] = []
  const records: string[] = []
  const written: Credentials[] = []
  const handedToService: Credentials[] = []
  let reads = 0
  const custody: CustodyLog = {
    begin: async (capability) => {
      records.push(`began ${capability}`)
      return {
        recorded: true,
        end: async (outcome) => {
          records.push(`ended ${capability} ${JSON.stringify(outcome)}`)
          return true
        },
      }
    },
    refused: async (capability, code) => {
      records.push(`refused ${capability} ${code}`)
      return true
    },
  }
  const deps: AdoptDependencies = {
    read: async () => {
      reads += 1
      return input
    },
    session: {
      update: async (action, updateOptions) => {
        calls.push(`update replaceInvalid=${updateOptions?.replaceInvalid === true}`)
        return action(stored)
      },
      discard: async (current, cause) => void calls.push(`discard ${current.device.id} ${cause}`),
      clearSignedOutMarker: async () => void calls.push("clearSignedOutMarker"),
      accessSnapshot: async () => written.at(-1) ?? stored,
    },
    store: { write: async (value) => void written.push(value) },
    storage: () => options.storage ?? "omo",
    deviceService: { adopt: async (value) => void handedToService.push(value) },
    custody,
  }
  return { deps, calls, records, written, handedToService, reads: () => reads }
}

const LATER = "2026-12-31T00:00:00.000Z"
const EARLIER = "2026-12-01T00:00:00.000Z"

describe("account.adopt's body", () => {
  test("#given an empty store #when a valid credential is adopted #then it is written, the marker cleared, the service handed it, and the answer names device and storage only", async () => {
    const incoming = credential("dev-a", LATER)
    const w = world(null, JSON.stringify(incoming))
    const answer = await accountAdopt(w.deps, {})
    expect(answer).toEqual({
      kind: "ok",
      value: { device: { id: "dev-a", name: "dev-a-name" }, storage: "omo" },
    })
    expect(w.written).toEqual([incoming])
    expect(w.handedToService).toEqual([incoming])
    expect(w.calls).toEqual(["update replaceInvalid=false", "clearSignedOutMarker"])
    expect(w.reads()).toBe(1)
    expect(JSON.stringify(answer)).not.toContain("canary")
  })

  test("#given input that is not a credential #then it is refused as invalid_credential and nothing is read from or written to the store", async () => {
    const w = world(credential("dev-a", LATER), "{not json")
    const answer = await accountAdopt(w.deps, {})
    expect(answer).toEqual({ kind: "refused", code: "invalid_credential" })
    expect({ calls: w.calls, written: w.written, service: w.handedToService }).toEqual({
      calls: [],
      written: [],
      service: [],
    })
    expect(w.records).toEqual(["refused account.adopt invalid_credential"])
  })

  test("#given a handle that cannot be read #then it is refused as invalid_credential and the store is never touched", async () => {
    const w = world(null, "")
    const answer = await accountAdopt(
      {
        ...w.deps,
        read: async () => {
          throw new TypeError("not a readable handle")
        },
      },
      {},
    )
    expect(answer).toEqual({ kind: "refused", code: "invalid_credential" })
    expect({ calls: w.calls, written: w.written }).toEqual({ calls: [], written: [] })
  })

  test("#given another device signed in and no replace #then it is a conflict naming the current device, and nothing changes", async () => {
    const w = world(credential("dev-current", LATER), JSON.stringify(credential("dev-b", LATER)))
    const answer = await accountAdopt(w.deps, {})
    expect(answer).toEqual({
      kind: "refused",
      code: "conflict",
      device: { id: "dev-current", name: "dev-current-name" },
    })
    expect({ written: w.written, service: w.handedToService }).toEqual({ written: [], service: [] })
    expect(w.calls).toEqual(["update replaceInvalid=false"])
  })

  test("#given another device signed in and replace #then the current one is discarded as replaced and the incoming one written", async () => {
    const incoming = credential("dev-b", EARLIER)
    const w = world(credential("dev-current", LATER), JSON.stringify(incoming))
    const answer = await accountAdopt(w.deps, { replace: true })
    expect(answer).toMatchObject({ kind: "ok", value: { device: { id: "dev-b" } } })
    expect(w.calls).toEqual(["update replaceInvalid=true", "discard dev-current replaced", "clearSignedOutMarker"])
    expect(w.written).toEqual([incoming])
    expect(w.handedToService).toEqual([incoming])
  })

  test("#given the renewal finds the session ended #then adopt fails with it and the custody log says so", async () => {
    const w = world(null, JSON.stringify(credential("dev-a", EARLIER)))
    const ended = new SessionEnded("ended", true, "device_revoked")
    const records: unknown[] = []
    const end = async (...record: unknown[]) => records.push(record) > 0
    const deps: AdoptDependencies = {
      ...w.deps,
      custody: { begin: async () => ({ recorded: true, end }), refused: async () => true },
      session: { ...w.deps.session, accessSnapshot: async () => Promise.reject(ended) },
      deviceService: { adopt: async (_value, renew) => void (await renew?.().catch(() => null)) },
    }
    expect(await accountAdopt(deps, {}).catch((error: unknown) => error)).toBe(ended)
    expect(records).toEqual([["failed", "session_ended"]])
  })

  test("#given another process signs out during the hand-over #then adopt fails and the custody log says so", async () => {
    const w = world(null, JSON.stringify(credential("dev-a", EARLIER)))
    const records: unknown[] = []
    const end = async (...record: unknown[]) => records.push(record) > 0
    const deps: AdoptDependencies = {
      ...w.deps,
      custody: { begin: async () => ({ recorded: true, end }), refused: async () => true },
      session: { ...w.deps.session, accessSnapshot: async () => null },
      deviceService: { adopt: async (_value, renew) => void (await renew?.()) },
    }
    expect(await accountAdopt(deps, {}).catch((error: unknown) => error)).toBeInstanceOf(SessionEnded)
    expect(records).toEqual([["failed", "session_ended"]])
  })

  test("#given the same device with a later expiry already stored #then the current credential is kept and handed to the service", async () => {
    const current = credential("dev-a", LATER)
    const w = world(current, JSON.stringify(credential("dev-a", EARLIER)))
    const answer = await accountAdopt(w.deps, {})
    expect(answer).toMatchObject({ kind: "ok", value: { device: { id: "dev-a" } } })
    expect(w.written).toEqual([])
    expect(w.handedToService).toEqual([current])
  })

  test("#given the same device whose stored refresh state is uncertain #then the incoming credential replaces it even with an earlier expiry", async () => {
    const incoming = credential("dev-a", EARLIER)
    const w = world(credential("dev-a", LATER, { refreshState: "uncertain" }), JSON.stringify(incoming))
    await accountAdopt(w.deps, {})
    expect(w.written).toEqual([incoming])
  })

  test("#given an incoming credential carrying local recovery markers #then they are not adopted", async () => {
    const w = world(
      null,
      JSON.stringify(credential("dev-a", LATER, { refreshState: "uncertain", refreshAttempt: { id: "x" } } as never)),
    )
    await accountAdopt(w.deps, {})
    expect(w.written).toHaveLength(1)
    expect(w.written[0]).not.toHaveProperty("refreshState")
    expect(w.written[0]).not.toHaveProperty("refreshAttempt")
  })

  test("#given a successful adopt #then the custody log holds one began/ended pair and no secret", async () => {
    const w = world(null, JSON.stringify(credential("dev-a", LATER)))
    await accountAdopt(w.deps, {})
    expect(w.records).toHaveLength(2)
    expect(w.records[0]).toBe("began account.adopt")
    expect(w.records[1]?.startsWith("ended account.adopt")).toBe(true)
    expect(w.records.join("\n")).not.toContain("canary")
  })
})
