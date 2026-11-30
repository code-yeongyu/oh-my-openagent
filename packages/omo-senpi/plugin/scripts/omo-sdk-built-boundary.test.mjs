import { afterAll, beforeAll, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { credentialId } from "../../../omo-opencode/src/cli/service-auth/keystore"
import { grant } from "../../../omo-opencode/src/cli/service-auth/test-support"

// The shipped root (runtime/omo-sdk/sdk.js) and its enroll file (runtime/omo-sdk/enroll.js) are two bundles with their own
// copies of the service-auth error classes. A refusal the root's session throws reaches the enroll file's mint client
// and revoke path, so they must read it through the classifier the root hands over, never by class identity: tested on
// the BUILT files, loaded together through the root's real loader, with the root's real session and a fake service.
const plugin = resolve(import.meta.dir, "..")
const serviceAuth = resolve(plugin, "../../omo-opencode/src/cli/service-auth")

const segment = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const refusal = (code, status, headers = {}) =>
  Response.json(
    { error: { code, message: "synthetic refusal", retryable: false, requestId: "test", detail: undefined } },
    { status, headers },
  )

let observed
let home
let server
afterAll(() => {
  server?.stop(true)
  if (home !== undefined) rmSync(home, { recursive: true, force: true })
})
beforeAll(async () => {
  if (process.platform !== "linux") return
  home = mkdtempSync(join(tmpdir(), "omo-sdk-built-boundary-"))
  let goneListed = true
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname
      if (path === "/v1/devices" && request.method === "GET")
        return Response.json({
          devices: [
            { id: grant.device.id, name: grant.device.name, revokedAt: null, current: true },
            ...(goneListed ? [{ id: "dev-gone", name: "gone", revokedAt: null }] : []),
          ],
        })
      // Another caller revoked it between the list and the delete: the account answers 404 and no longer lists it.
      if (path === "/v1/devices/dev-gone" && request.method === "DELETE") {
        goneListed = false
        return refusal("not_found", 404)
      }
      if (path === "/v1/device-invites" && request.method === "POST") {
        const { name } = await request.json()
        return name === "off" ? refusal("not_available", 403) : refusal("rate_limited", 429, { "retry-after": "30" })
      }
      return new Response(null, { status: 404 })
    },
  })
  const api = server.url.origin
  // The signed-in CLI device in the private state file (no Secret Service on this bus): an unexpired token whose issuer
  // is this service, and a real registered signing key, since the mint signs its assertion before it is sent.
  const signing = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")
  const accessToken = `${segment({ alg: "EdDSA" })}.${segment({ iss: api, acc: "acc-1", dev: grant.device.id })}.sig`
  const stateDir = join(home, ".omo", "account-state")
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(
    join(stateDir, `omo-cli-${credentialId(api)}.json`),
    JSON.stringify({ ...grant, accessToken, signingPrivateKey: signing, sealingPrivateKey: "synthetic-sealing" }),
    { mode: 0o600 },
  )
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      join(serviceAuth, "state-file-cli.fixture.ts"),
      join(import.meta.dir, "omo-sdk-built-boundary.child.mjs"),
    ],
    {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_RUNTIME_DIR: join(home, "xdg-run"),
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        NO_PROXY: "127.0.0.1",
        OMO_SERVICE_API_URL: api,
        OMO_TEST_CREDENTIAL_LOCK_HOME: home,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`the built-bundle child exited ${code}: ${stderr}`)
  observed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "null")
}, 120_000)

test.skipIf(process.platform !== "linux")(
  "#given the built root and enroll files in one process #when the root's session refuses a mint #then enroll answers the typed code instead of a failed account read",
  () => {
    expect(observed?.invitesOff).toMatchObject({ kind: "error", error: { code: "invites_off" } })
    expect(observed?.rateLimited).toMatchObject({
      kind: "error",
      error: { code: "rate_limited", details: { retryAfterSeconds: 30 } },
    })
  },
)

test.skipIf(process.platform !== "linux")(
  "#given the built files #when the delete answers 404 because the device is already gone #then devices.revoke counts it revoked, and its own refusals carry the root registry's next_action",
  () => {
    expect(observed?.revokedConcurrently).toEqual({
      kind: "ok",
      value: { revoked: true, device: { id: "dev-gone", name: "gone" } },
    })
    expect(observed?.revokeUnknown).toMatchObject({ kind: "error", error: { code: "not_found" } })
    expect(observed?.revokeUnknown?.error?.next_action).toEqual(expect.stringMatching(/\S/))
  },
)
