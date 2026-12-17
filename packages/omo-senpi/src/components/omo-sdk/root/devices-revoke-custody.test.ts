import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { type Credentials, RequestFailure } from "@oh-my-opencode/account-core"
import { type CustodyLog, custodyLog, custodyLogPath } from "@oh-my-opencode/account-core/calls/custody-log"
import { assembleOmoSdk } from "../assembly"

// devices.revoke at the root (#15565, security design 8.2): it bears custody like account.forget, so every run writes a
// started and a terminal record joined by one operation, each refusal is decided before any revocation request, and a
// custody log that cannot be written never blocks the revoke but is said in its answer.

const ORIGIN = "https://accounts.example.test"
const HERE: Credentials = {
  accessToken: "access-fixture",
  accessTokenExpiresAt: "2030-01-01T00:00:00.000Z",
  refreshToken: "refresh-fixture",
  device: { id: "laptop-0001", name: "laptop" },
  signingPrivateKey: "signing-fixture",
  sealingPrivateKey: "sealing-fixture",
}

function recorder() {
  const calls: string[] = []
  const log: CustodyLog = {
    begin: async (capability) => {
      calls.push(`begin ${capability}`)
      return {
        recorded: true,
        end: async (outcome, code) => {
          calls.push(`end ${capability} ${outcome}${code === undefined ? "" : ` ${code}`}`)
          return true
        },
      }
    },
    refused: async (capability, code) => {
      calls.push(`refused ${capability} ${code}`)
      return true
    },
  }
  return { calls, log }
}

type Account = {
  readonly devices?: Readonly<Record<string, string>>
  readonly signedOut?: true
  readonly listUnreadable?: true
  readonly custody?: CustodyLog
  readonly markerEnv?: Readonly<Record<string, string>>
}

function rootOf(account: Account = {}) {
  const names = new Map(Object.entries(account.devices ?? { "laptop-0001": "laptop", "studio-0001": "desk" }))
  const requests: string[] = []
  const recorded = recorder()
  const sdk = assembleOmoSdk(
    {
      env: { OMO_SERVICE_API_URL: ORIGIN },
      cwd: "/work",
      ports: {
        desktopLaunch: () => false,
        custody: account.custody ?? recorded.log,
        credentialStore: { read: async () => (account.signedOut === true ? null : HERE) },
        session: {
          accessToken: async () => "access-fixture",
          request: async (path, init) => {
            requests.push(`${init.method ?? "GET"} ${path}`)
            if (init.method === "DELETE") {
              names.delete(decodeURIComponent(path.slice("/v1/devices/".length)))
              return null
            }
            if (account.listUnreadable === true) throw new RequestFailure(false, 503)
            return {
              devices: [...names].map(([id, name]) => ({ id, name, revokedAt: null, current: id === HERE.device.id })),
            }
          },
        },
      },
    },
    account.markerEnv === undefined ? {} : { markerEnv: account.markerEnv },
  )
  return { sdk, requests, calls: recorded.calls }
}

const deleted = (requests: readonly string[]) => requests.filter((request) => request.startsWith("DELETE"))

describe("devices.revoke custody at the root (#15565)", () => {
  test("#given another device named by its id and name #when revoked #then only it is deleted, read back, and one started and terminal ok pair is written", async () => {
    const { sdk, requests, calls } = rootOf()
    expect(await sdk.devices.revoke({ device: "studio-0001", confirm_name: "desk" })).toEqual({
      kind: "ok",
      value: { revoked: true, device: { id: "studio-0001", name: "desk" } },
    })
    expect(requests).toEqual(["GET /v1/devices", "DELETE /v1/devices/studio-0001", "GET /v1/devices"])
    expect(calls).toEqual(["begin devices.revoke", "end devices.revoke ok"])
  })

  const REFUSALS: ReadonlyArray<{
    readonly name: string
    readonly account: Account
    readonly input: { readonly device: string; readonly confirm_name: string }
    readonly error: Readonly<Record<string, unknown>>
    readonly terminal: string
  }> = [
    {
      name: "this device",
      account: {},
      input: { device: "laptop-0001", confirm_name: "laptop" },
      error: { code: "invalid_arguments", details: { reason: "this_device", deviceId: "laptop-0001" } },
      terminal: "refused invalid_arguments",
    },
    {
      name: "a name two devices share",
      account: { devices: { "laptop-0001": "laptop", "studio-0001": "desk", "office-0001": "desk" } },
      input: { device: "desk", confirm_name: "desk" },
      error: {
        code: "ambiguous_target",
        details: { candidates: [{ device: "studio-0001" }, { device: "office-0001" }] },
      },
      terminal: "refused ambiguous_target",
    },
    {
      name: "no matching device",
      account: {},
      input: { device: "nowhere-0001", confirm_name: "desk" },
      error: { code: "not_found" },
      terminal: "refused not_found",
    },
    {
      name: "a confirm_name that is not the device's name",
      account: {},
      input: { device: "studio-0001", confirm_name: "laptop" },
      error: { code: "invalid_arguments", details: { reason: "confirmation_mismatch", deviceId: "studio-0001" } },
      terminal: "refused invalid_arguments",
    },
    {
      name: "a signed-out device",
      account: { signedOut: true },
      input: { device: "studio-0001", confirm_name: "desk" },
      error: { code: "signed_out" },
      terminal: "refused signed_out",
    },
    {
      name: "a device list that cannot be read",
      account: { listUnreadable: true },
      input: { device: "studio-0001", confirm_name: "desk" },
      error: { code: "service_unreachable" },
      terminal: "failed service_unreachable",
    },
  ]

  for (const refusal of REFUSALS)
    test(`#given ${refusal.name} #when revoked #then it is refused before any revocation request and its terminal record says so`, async () => {
      const { sdk, requests, calls } = rootOf(refusal.account)
      expect(await sdk.devices.revoke(refusal.input)).toMatchObject({ kind: "error", error: refusal.error })
      expect(deleted(requests)).toEqual([])
      expect(calls).toEqual(["begin devices.revoke", `end devices.revoke ${refusal.terminal}`])
    })

  test("#given an agent-session marker #when revoked #then the gate's refusal is one refused record and nothing is read", async () => {
    const { sdk, requests, calls } = rootOf({ markerEnv: { PI_CODING_AGENT: "true" } })
    expect(await sdk.devices.revoke({ device: "studio-0001", confirm_name: "desk" })).toMatchObject({
      kind: "error",
      error: { details: { reason: "agent_session" } },
    })
    expect({ requests, calls }).toEqual({ requests: [], calls: ["refused devices.revoke sender_not_allowed"] })
  })

  test("#given a custody log that cannot be written #when another device is revoked #then the revoke still runs and its answer carries audit_unavailable", async () => {
    const unwritable: CustodyLog = {
      begin: async () => ({ recorded: false, end: async () => false }),
      refused: async () => false,
    }
    const { sdk, requests } = rootOf({ custody: unwritable })
    expect(await sdk.devices.revoke({ device: "studio-0001", confirm_name: "desk" })).toEqual({
      kind: "ok",
      value: { revoked: true, device: { id: "studio-0001", name: "desk" }, audit_unavailable: true },
    })
    expect(deleted(requests)).toEqual(["DELETE /v1/devices/studio-0001"])
  })

  test("#given the account home's custody log #when a device is revoked by a canary reference #then the pair is written and no argument appears in it", async () => {
    const home = await mkdtemp(join(tmpdir(), "omo-revoke-custody-"))
    try {
      const reference = "studio-canary-reference"
      const confirmation = "canary-confirm-name"
      const log = custodyLog({ home, principal: { kind: "script", id: "501" } })
      const { sdk } = rootOf({ custody: log, devices: { "laptop-0001": "laptop", [reference]: confirmation } })
      expect(await sdk.devices.revoke({ device: reference, confirm_name: confirmation })).toMatchObject({ kind: "ok" })
      const text = await readFile(custodyLogPath(home), "utf8")
      const records = text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
      expect(records.map((record) => [record.capability, record.phase, record.outcome ?? null])).toEqual([
        ["devices.revoke", "started", null],
        ["devices.revoke", "terminal", "ok"],
      ])
      expect(new Set(records.map((record) => record.operation_id)).size).toBe(1)
      expect([text.includes(reference), text.includes(confirmation)]).toEqual([false, false])
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
