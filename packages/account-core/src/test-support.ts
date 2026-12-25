import { onTestFinished } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SecretApi } from "./keystore"
import { createCredentialStore } from "./keystore"

export const grant = {
  accessToken: "synthetic-access-token",
  accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
  refreshToken: "synthetic-refresh-token",
  offlineGrant: "synthetic-offline-grant",
  device: { id: "device-1", name: "Test CLI" },
}
export const privateKeys = {
  signingPrivateKey: "synthetic-signing-private",
  sealingPrivateKey: "synthetic-sealing-private",
}
export const refusal = (code: string, detail?: unknown, status = 400) =>
  Response.json(
    { error: { code, message: "synthetic refusal", retryable: false, requestId: "test", detail } },
    { status },
  )
/** A device list naming no device of this sign-in, so the post-refresh device fix-up (#13651) sends nothing more. */
export const noOwnDevice = (request: Request): Response | undefined =>
  new URL(request.url).pathname === "/v1/devices" ? Response.json({ devices: [], browsers: [] }) : undefined
export const limitDetail = { reason: "device_limit", managementToken: "synthetic-management", used: 2, limit: 2 }

// A test that times out is abandoned, not stopped: its call can still write into its home after onTestFinished removed it,
// and a recursive mkdir recreates the directory (Gorky's run of #15803 left two such homes). Each home is also handed to
// the test temp root's teardown (test-temp-root.ts), which removes it once more before it checks for leftovers.
const REMOVE_AT_TEARDOWN = Symbol.for("omo.test-temp-root.remove-at-teardown")

function removeAtTeardown(path: string): void {
  const registered: unknown = Reflect.get(globalThis, REMOVE_AT_TEARDOWN)
  const paths = registered instanceof Set ? registered : new Set<string>()
  if (!(registered instanceof Set)) Reflect.set(globalThis, REMOVE_AT_TEARDOWN, paths)
  paths.add(path)
}

export async function temporaryHome() {
  const home = await mkdtemp(join(tmpdir(), "omo-login-test-"))
  removeAtTeardown(home)
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  return home
}

// A refresh child gets no secret and no inherited environment, only the variables an OS-started process always has. On
// Windows that includes SystemRoot and WINDIR, which the system's own libraries (Winsock, the crypto providers) read.
// They are not what made those children slow on CI: measured on a Windows runner, a child with this environment reads
// its process identity through kernel32 in 1 ms and starts as fast as one with the full environment (#16323).
const WINDOWS_SYSTEM_KEYS = ["SystemRoot", "SystemDrive", "WINDIR", "PATHEXT", "ComSpec"] as const

export function childEnv(home: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: home, USERPROFILE: home }
  if (process.platform === "win32") for (const key of WINDOWS_SYSTEM_KEYS) env[key] = process.env[key]
  return env
}

let noProxyHolders = 0
let noProxyBefore: string | undefined

function holdNoProxy() {
  if (noProxyHolders === 0) {
    noProxyBefore = process.env.NO_PROXY
    process.env.NO_PROXY = "127.0.0.1"
  }
  noProxyHolders += 1
  onTestFinished(() => {
    noProxyHolders -= 1
    if (noProxyHolders > 0) return
    if (noProxyBefore === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = noProxyBefore
  })
}

export function fakeApi(handler: (request: Request) => Response | Promise<Response>) {
  holdNoProxy()
  // No idle limit: a request that is never answered must be ended by the client's own bound, not by this server.
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: handler })
  onTestFinished(() => server.stop(true))
  return server.url.origin
}

export function memorySecrets() {
  const values = new Map<string, string>()
  const writes: string[] = []
  const api: SecretApi = {
    get: async ({ service, name }) => values.get(`${service}:${name}`) ?? null,
    set: async ({ service, name, value }) => {
      writes.push(value)
      values.set(`${service}:${name}`, value)
    },
    delete: async ({ service, name }) => values.delete(`${service}:${name}`),
  }
  return {
    api,
    values,
    writes,
    store: (origin: string) =>
      createCredentialStore(origin, { secrets: api, platform: process.platform, lockProbe: async () => "unlocked" }),
  }
}

export function clock() {
  let current = Date.parse("2030-01-01T00:00:00Z")
  const delays: number[] = []
  return {
    now: () => current,
    delays,
    sleep: async (ms: number) => {
      delays.push(ms)
      current += ms
    },
  }
}

export const minted = {
  deviceCode: `dc.${"a".repeat(43)}`,
  userCode: "BCDF-GHJK",
  matchingCode: "482 913",
  verificationUri: "https://signin.omo.dev/device?code=BCDF-GHJK",
  expiresAt: "2030-01-01T00:05:00.000Z",
  intervalSeconds: 5,
}
