import { generateKeyPairSync } from "node:crypto"
import { ApiRefusal, type Credentials, RequestFailure } from "@oh-my-opencode/account-core"

import type { AccountAccessPorts } from "../../../packages/omo-senpi/src/components/omo-sdk/access"
import type { Recorder } from "./recorder"

// The account ports (credentialStore, session) over one recorder. The session port is the account service's HTTP
// client, so each request is named by the operation its path and method are: GET /v1/devices is `devices.list`, PATCH
// /v1/devices/<id> is `devices.rename {id, name}`, DELETE /v1/devices/<id> is `devices.revoke {id}`, GET /v1/me is `me`,
// POST /v1/device-invites is `devices.invite {signingKey, platform, name}` (it answers a fixed invite unless stated), and
// POST /v1/device-invites/grant is `devices.grantSpend {signingKey, platform, name, grant, session, provider}` (likewise).
// A stated stimulus becomes the service's own answer: a device list, `{ error: { status, code } }` an ApiRefusal,
// `{ error: "request_failed" }` a RequestFailure. With no stated list the account holds the scenario table's roster
// (laptop, desktop, mini), and a revoke the fake answered leaves it, so a read-back sees the device gone.
// `"pending"` is no answer until the request's signal aborts, and a request whose signal has already aborted is never
// sent. A held request lets the scenario's virtual clock run on (`clock`), so a deadline_ms passes in virtual time, never
// on a wall-clock timer that races the request (review of #15560 at edd31e0097, M2).

const SIGNED_IN_DEVICE = { id: "dev-1", name: "laptop" } as const
// How far a held request moves the virtual clock: past any deadline_ms or abort a scenario states.
const HELD_FOR_MS = 60_000
// A device token names its issuer, account and device, and the device holds a real Ed25519 key, so a mint signs.
const segment = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url")
const ACCESS_TOKEN = `${segment({ alg: "EdDSA" })}.${segment({ iss: "https://auth.example.test", acc: "acc-1", dev: "dev-1" })}.sig`
const SIGNING_KEY = generateKeyPairSync("ed25519")
  .privateKey.export({ format: "der", type: "pkcs8" })
  .toString("base64")
const INVITE = { invite: `dit1.YWNjLTE.${"p".repeat(43)}`, expiresAt: "2099-01-01T00:05:00.000Z" }
const ROSTER = [SIGNED_IN_DEVICE, { id: "dev-2", name: "desktop" }, { id: "dev-3", name: "mini" }] as const

const credentials = (device: { readonly id: string; readonly name: string }): Credentials => ({
  accessToken: ACCESS_TOKEN,
  accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
  refreshToken: "fake-refresh-token",
  device,
  signingPrivateKey: SIGNING_KEY,
  sealingPrivateKey: "fake-sealing-key",
})

function thrown(result: unknown): Error | undefined {
  const error = typeof result === "object" && result !== null ? Reflect.get(result, "error") : undefined
  if (error === undefined) return undefined
  if (error === "request_failed") return new RequestFailure(true)
  const status = Reflect.get(Object(error), "status")
  const code = Reflect.get(Object(error), "code")
  const detail = Reflect.get(Object(error), "detail")
  const retryAfter = Reflect.get(Object(error), "retry_after")
  if (typeof status === "number")
    return new ApiRefusal(
      typeof code === "string" ? code : "refused",
      status,
      undefined,
      typeof retryAfter === "number" ? String(retryAfter) : null,
      { wire: { code: typeof code === "string" ? code : "refused", detail } },
    )
  return new Error(`fake session: unreadable stimulus ${JSON.stringify(result)}`)
}

function pending(signal: AbortSignal | null | undefined, op: string): Promise<never> {
  if (signal === undefined || signal === null)
    return Promise.reject(new Error(`fake session: a pending ${op} needs the request's signal to end it`))
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
}

const listed = (devices: readonly object[]) => ({
  devices: devices.map((device) => ({ current: false, revokedAt: null, ...device })),
})

function operation(path: string, init: RequestInit): { op: string; args: Record<string, unknown> } {
  const method = (init.method ?? "GET").toUpperCase()
  if (path === "/v1/devices" && method === "GET") return { op: "devices.list", args: {} }
  if (path === "/v1/me" && method === "GET") return { op: "me", args: {} }
  if (path === "/v1/device-invites" && method === "POST") {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    return {
      op: "devices.invite",
      args: { signingKey: body["signingKey"], platform: body["platform"], name: body["name"] },
    }
  }
  if (path === "/v1/device-invites/grant" && method === "POST") {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    const { signingKey, platform, name, grant, session, provider } = body
    return { op: "devices.grantSpend", args: { signingKey, platform, name, grant, session, provider } }
  }
  const named = /^\/v1\/devices\/([^/]+)$/.exec(path)
  const id = decodeURIComponent(named?.[1] ?? "")
  if (named !== null && method === "PATCH") {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    return { op: "devices.rename", args: { id, name: body["name"] } }
  }
  if (named !== null && method === "DELETE") return { op: "devices.revoke", args: { id } }
  throw new Error(`fake session: ${method} ${path} is not an account operation this fake knows`)
}

export function accountPorts(
  recorder: Recorder,
  options: { readonly desktopLaunch?: boolean; readonly clock?: { readonly advance: (ms: number) => void } } = {},
): AccountAccessPorts {
  const revoked = new Set<unknown>()
  return {
    desktopLaunch: () => options.desktopLaunch === true,
    credentialStore: {
      read: async () => {
        const { result } = recorder.record("credentialStore", "read")
        if (result === null) return null
        const device = Reflect.get(Object(result), "device") as Credentials["device"] | undefined
        return credentials(device ?? SIGNED_IN_DEVICE)
      },
    },
    session: {
      accessToken: async () => ACCESS_TOKEN,
      request: async (path, init) => {
        const { op, args } = operation(path, init)
        init.signal?.throwIfAborted()
        const { result } = recorder.record("session", op, args)
        if (result === "pending") {
          const held = pending(init.signal, op)
          options.clock?.advance(HELD_FOR_MS)
          return await held
        }
        const failure = thrown(result)
        if (failure !== undefined) throw failure
        if (op === "devices.list")
          return listed(Array.isArray(result) ? result : ROSTER.filter((device) => !revoked.has(device.id)))
        if (op === "devices.revoke") revoked.add(args["id"])
        if (op === "devices.invite" || op === "devices.grantSpend") return result ?? INVITE
        return result ?? {}
      },
    },
  }
}
