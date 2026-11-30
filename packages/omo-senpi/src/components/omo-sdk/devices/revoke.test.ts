import { describe, expect, test } from "bun:test"
import { ApiRefusal, type Credentials } from "@oh-my-opencode/omo-opencode/service-auth"
import { createAccountAccess } from "../access"
import { devicesRevoke } from "./revoke"

// devices.revoke's resolver cases beyond the parity scenarios (script/sdk-parity/scenarios/devices.json, which own the
// read-back success, an unknown device, this device, a wrong confirm_name and a signed-out caller): a shared name and a
// shared six-character prefix revoke nothing, a unique prefix revokes, and a device still listed after the DELETE does
// not count as revoked.

const stored: Credentials = {
  accessToken: "access-fixture",
  accessTokenExpiresAt: "2030-01-01T00:00:00.000Z",
  refreshToken: "refresh-fixture",
  device: { id: "laptop-0001", name: "laptop" },
  signingPrivateKey: "signing-fixture",
  sealingPrivateKey: "sealing-fixture",
}

function account(
  devices: Record<string, string>,
  onDelete: "removes" | "keeps-listed" = "removes",
  onList: () => void = () => undefined,
) {
  const names = new Map(Object.entries(devices))
  const deletes: string[] = []
  const access = createAccountAccess({
    env: { OMO_SERVICE_API_URL: "https://accounts.example.test" },
    cwd: "/",
    ports: {
      desktopLaunch: () => false,
      credentialStore: { read: async () => stored },
      session: {
        accessToken: async () => "access-fixture",
        request: async (path, init) => {
          if (init.method === "DELETE") {
            const id = decodeURIComponent(path.slice("/v1/devices/".length))
            deletes.push(id)
            if (!names.has(id)) throw new ApiRefusal("not_found", 404)
            if (onDelete === "removes") names.delete(id)
            return null
          }
          onList()
          return {
            devices: [...names].map(([id, name]) => ({ id, name, revokedAt: null, current: id === stored.device.id })),
          }
        },
      },
    },
  })
  return { revoke: devicesRevoke(access), deletes }
}

describe("devices.revoke", () => {
  test("#given two devices with the same name #when revoked by that name #then ambiguous_target names both and nothing is deleted", async () => {
    const { revoke, deletes } = account({ "laptop-0001": "laptop", "studio-0001": "desktop", "office-0001": "desktop" })
    const answer = await revoke({ device: "desktop", confirm_name: "desktop" })
    expect(answer).toMatchObject({ kind: "error", error: { code: "ambiguous_target" } })
    if (answer.kind !== "error") throw new Error("expected a refusal")
    const candidates = answer.error.details?.["candidates"]
    expect(Array.isArray(candidates) ? candidates.map((candidate) => candidate.device) : []).toEqual([
      "studio-0001",
      "office-0001",
    ])
    expect(deletes).toEqual([])
  })

  test("#given a six-character prefix two ids share #when revoked by it #then ambiguous_target and nothing is deleted", async () => {
    const { revoke, deletes } = account({ "laptop-0001": "laptop", "studio-0001": "desk", "studio-0002": "mini" })
    expect(await revoke({ device: "studio", confirm_name: "desk" })).toMatchObject({
      error: { code: "ambiguous_target" },
    })
    expect(deletes).toEqual([])
  })

  test("#given a unique prefix and the device's name #when revoked #then that device is deleted and read back gone", async () => {
    const { revoke, deletes } = account({ "laptop-0001": "laptop", "studio-0001": "desk", "office-0002": "mini" })
    expect(await revoke({ device: "studio", confirm_name: "desk" })).toEqual({
      kind: "ok",
      value: { revoked: true, device: { id: "studio-0001", name: "desk" } },
    })
    expect(deletes).toEqual(["studio-0001"])
  })

  test("#given the caller's signal aborts while the listing is read #when revoked #then cancelled and nothing is deleted", async () => {
    const stop = new AbortController()
    const { revoke, deletes } = account({ "laptop-0001": "laptop", "studio-0001": "desk" }, "removes", () =>
      stop.abort(),
    )
    expect(await revoke({ device: "studio-0001", confirm_name: "desk" }, stop.signal)).toMatchObject({
      kind: "error",
      error: { code: "cancelled" },
    })
    expect(deletes).toEqual([])
  })

  test("#given a deadline already passed #when revoked #then timeout and the account is never read", async () => {
    let listings = 0
    const { revoke, deletes } = account({ "laptop-0001": "laptop", "studio-0001": "desk" }, "removes", () => {
      listings += 1
    })
    const passed = AbortSignal.abort(new DOMException("deadline", "TimeoutError"))
    expect(await revoke({ device: "studio-0001", confirm_name: "desk" }, passed)).toMatchObject({
      kind: "error",
      error: { code: "timeout" },
    })
    expect({ listings, deletes }).toEqual({ listings: 0, deletes: [] })
  })

  test("#given the account still lists the device after the DELETE #when revoked #then it is not counted as revoked", async () => {
    const { revoke } = account({ "laptop-0001": "laptop", "studio-0001": "desk" }, "keeps-listed")
    expect(await revoke({ device: "studio-0001", confirm_name: "desk" })).toMatchObject({
      kind: "error",
      error: { code: "internal_error", details: { reason: "still_live", deviceId: "studio-0001" } },
    })
  })
})
