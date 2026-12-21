import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import type { CredentialStore } from "../../account-core/src/keystore"
import type { Credentials } from "../../account-core/src/protocol"
import { ACCOUNT_EXIT, type AccountCommandDependencies, runAccountVerb } from "../account-cli"

const homes: string[] = []
const servers: { stop: (closeActive?: boolean) => void }[] = []

afterAll(() => {
  for (const server of servers) server.stop(true)
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

const SENTINELS = {
  accessToken: "SENTINEL_ACCESS_TOKEN_17043_DO_NOT_LEAK",
  refreshToken: "SENTINEL_REFRESH_TOKEN_17043_DO_NOT_LEAK",
  signingPrivateKey: "U0VOVElORUxfU0lHTklOR19QUklWQVRFX0tFWV8xNzA0Mw==",
  sealingPrivateKey: "U0VOVElORUxfU0VBTElOR19QUklWQVRFX0tFWV8xNzA0Mw==",
  offlineGrant: "SENTINEL_OFFLINE_GRANT_KEY_MATERIAL_17043_DO_NOT_LEAK",
  freshAuthorizationProof: "SENTINEL_FRESH_AUTH_PROOF_17043_DO_NOT_LEAK",
} as const

const ALL_SENTINELS = Object.values(SENTINELS)

function seededCredential(): Credentials {
  return {
    accessToken: SENTINELS.accessToken,
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    refreshToken: SENTINELS.refreshToken,
    device: { id: "dev_seeded_17043", name: "seeded-device" },
    signingPrivateKey: SENTINELS.signingPrivateKey,
    sealingPrivateKey: SENTINELS.sealingPrivateKey,
    offlineGrant: SENTINELS.offlineGrant,
    freshAuthorizationProof: SENTINELS.freshAuthorizationProof,
    accountId: "acct_seeded_17043",
  }
}

function createSpyHarness() {
  const initial = seededCredential()
  let stored: Credentials | null = structuredClone(initial)
  const sideEffects: string[] = []
  const requests: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      requests.push(`${req.method} ${new URL(req.url).pathname}`)
      return new Response("unexpected network call", { status: 500 })
    },
  })
  servers.push(server)
  const home = mkdtempSync(join(tmpdir(), "omo-account-help-"))
  homes.push(home)

  const backingStore: CredentialStore = {
    read: async () => {
      sideEffects.push("store.read")
      return stored
    },
    readAuthoritative: async () => {
      sideEffects.push("store.readAuthoritative")
      return stored
    },
    write: async (next) => {
      sideEffects.push("store.write")
      stored = next
    },
    clear: async () => {
      sideEffects.push("store.clear")
      stored = null
    },
    storage: () => {
      sideEffects.push("store.storage")
      return "keyring"
    },
  }

  const out: string[] = []
  const err: string[] = []
  const dependencies: AccountCommandDependencies = {
    api: `http://127.0.0.1:${server.port}`,
    get store(): CredentialStore {
      sideEffects.push("store.getter")
      return backingStore
    },
    home,
    pinDir: () => {
      sideEffects.push("pinDir")
      return join(home, "sync-device")
    },
    beforeKeysDiscarded: async () => {
      sideEffects.push("beforeKeysDiscarded")
    },
    deviceService: {
      adopt: async () => {
        sideEffects.push("deviceService.adopt")
      },
      forget: async () => {
        sideEffects.push("deviceService.forget")
      },
    },
    setUpDeviceService: async () => {
      sideEffects.push("setUpDeviceService")
      return "not_on"
    },
    deviceServiceSetup: () => {
      sideEffects.push("deviceServiceSetup")
      return undefined
    },
    readStdin: async () => {
      sideEffects.push("readStdin")
      return JSON.stringify(seededCredential())
    },
    output: (line) => out.push(line),
    error: (line) => err.push(line),
  }

  return {
    dependencies,
    initial,
    currentStore: () => stored,
    sideEffects,
    requests,
    out,
    err,
  }
}

function assertNoSecrets(out: readonly string[], err: readonly string[]) {
  const combined = [...out, ...err].join("\n")
  for (const sentinel of ALL_SENTINELS) {
    expect(combined).not.toContain(sentinel)
  }
}

describe("omo account --help / -h and fail-closed flag validation (#17043)", () => {
  const helpMatrix: readonly { readonly args: readonly string[]; readonly expectedToken: string }[] = [
    { args: ["--help"], expectedToken: "usage: omo account" },
    { args: ["-h"], expectedToken: "usage: omo account" },
    { args: ["show", "--help"], expectedToken: "show" },
    { args: ["show", "-h"], expectedToken: "show" },
    { args: ["show", "--account", "acct-1", "--help"], expectedToken: "show" },
    { args: ["adopt", "--help"], expectedToken: "adopt" },
    { args: ["adopt", "-h"], expectedToken: "adopt" },
    { args: ["adopt", "--replace", "--help"], expectedToken: "adopt" },
    { args: ["token", "--help"], expectedToken: "token" },
    { args: ["token", "-h"], expectedToken: "token" },
    { args: ["export", "--help"], expectedToken: "export" },
    { args: ["export", "-h"], expectedToken: "export" },
    { args: ["forget", "--help"], expectedToken: "forget" },
    { args: ["forget", "-h"], expectedToken: "forget" },
    { args: ["forget", "--device", "dev_seeded_17043", "--help"], expectedToken: "forget" },
    { args: ["devices", "--help"], expectedToken: "devices" },
    { args: ["devices", "-h"], expectedToken: "devices" },
    { args: ["devices", "revoke", "--help"], expectedToken: "devices revoke" },
    { args: ["devices", "revoke", "-h"], expectedToken: "devices revoke" },
    { args: ["devices", "revoke", "dev_other", "--help"], expectedToken: "devices revoke" },
    { args: ["sign-in", "--help"], expectedToken: "sign-in" },
    { args: ["sign-in", "-h"], expectedToken: "sign-in" },
    { args: ["sign-in", "--stdin", "--help"], expectedToken: "sign-in" },
    { args: ["sign-in", "--check", "-h"], expectedToken: "sign-in" },
    { args: ["retire-sync", "--help"], expectedToken: "retire-sync" },
    { args: ["retire-sync", "-h"], expectedToken: "retire-sync" },
    { args: ["retire-sync", "--account", "acct-1", "--help"], expectedToken: "retire-sync" },
    { args: ["store", "--help"], expectedToken: "store" },
    { args: ["store", "-h"], expectedToken: "store" },
    { args: ["store", "status", "--help"], expectedToken: "store" },
    { args: ["store", "enable", "-h"], expectedToken: "store" },
    { args: ["store", "disable", "--help"], expectedToken: "store" },
    { args: ["store", "disable", "--discard", "-h"], expectedToken: "store" },
  ]

  test.each(helpMatrix.map((entry) => [entry.args.join(" "), entry] as const))(
    "#given a seeded credential store #when running `omo account %s` #then help prints with exit 0 and zero side effects or secret leaks",
    async (_label, { args, expectedToken }) => {
      const harness = createSpyHarness()
      const code = await runAccountVerb(harness.dependencies, args)

      expect(code).toBe(ACCOUNT_EXIT.ok)
      expect(harness.err).toEqual([])
      expect(harness.out.length).toBe(1)
      expect(harness.out[0]).toContain("usage: omo account")
      expect(harness.out[0]).toContain(expectedToken)
      assertNoSecrets(harness.out, harness.err)
      expect(harness.sideEffects).toEqual([])
      expect(harness.requests).toEqual([])
      expect(harness.currentStore()).toEqual(harness.initial)
    },
  )

  const unknownFlagsMatrix: readonly (readonly string[])[] = [
    ["export", "--dry-run"],
    ["export", "--check"],
    ["export", "--json"],
    ["export", "--no-print"],
    ["export", "-v"],
    ["export", "unexpected-arg"],
    ["export", "--", "--help"],
    ["token", "--dry-run"],
    ["token", "--check"],
    ["token", "--json"],
    ["token", "--bogus"],
    ["token", "-v"],
    ["token", "unexpected-arg"],
    ["show", "--bogus"],
    ["show", "--json"],
    ["show", "--account"],
    ["show", "--account", ""],
    ["show", "--account", "--other"],
    ["show", "--account", "acct-1", "--extra"],
    ["adopt", "--bogus"],
    ["adopt", "--dry-run"],
    ["adopt", "--replace", "--bogus"],
    ["forget", "--bogus"],
    ["forget", "--device"],
    ["forget", "--device", "--other"],
    ["forget", "--device", "dev-1", "--extra"],
    ["devices", "--bogus"],
    ["devices", "revoke"],
    ["devices", "revoke", "--bogus"],
    ["devices", "revoke", "dev-1", "--extra"],
    ["sign-in", "--bogus"],
    ["sign-in", "--stdin", "--extra"],
    ["sign-in", "--check", "--extra"],
    ["retire-sync", "--bogus"],
    ["retire-sync", "--account"],
    ["retire-sync", "--account", "--other"],
    ["store", "--bogus"],
    ["store", "status", "--extra"],
    ["store", "enable", "--extra"],
    ["store", "disable", "--bogus"],
    ["unknown-verb", "--help"],
    ["unknown-verb", "-h"],
  ]

  test.each(unknownFlagsMatrix.map((args) => [args.join(" "), args] as const))(
    "#given a seeded credential store #when running `omo account %s` #then unknown flags fail closed with exit 2 and zero side effects or secret leaks",
    async (_label, args) => {
      const harness = createSpyHarness()
      const code = await runAccountVerb(harness.dependencies, args)

      expect(code).toBe(ACCOUNT_EXIT.invalid)
      expect(harness.out).toEqual([])
      expect(harness.err.length).toBeGreaterThan(0)
      assertNoSecrets(harness.out, harness.err)
      expect(harness.sideEffects).toEqual([])
      expect(harness.requests).toEqual([])
      expect(harness.currentStore()).toEqual(harness.initial)
    },
  )

  test("#given a seeded store through the real omo account CLI entrypoint #when running export/token/forget/devices revoke with --help, -h, and --dry-run #then no secrets leak and the stored credential stays intact", async () => {
    const packageRoot = resolve(import.meta.dir, "..")
    const packageJson: { bin: { omo: string } } = await Bun.file(join(packageRoot, "package.json")).json()
    const omoEntry = join(packageRoot, packageJson.bin.omo)
    const home = mkdtempSync(join(tmpdir(), "omo-account-help-entry-"))
    const runtimeDir = mkdtempSync(join(tmpdir(), "omo-account-help-runtime-"))
    homes.push(home, runtimeDir)
    const seeded = seededCredential()
    const baseEnv = {
      PATH: process.platform === "linux" ? "/usr/bin:/bin" : process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      XDG_RUNTIME_DIR: runtimeDir,
      OMO_RUNTIME: "bun",
      OMO_SERVICE_API_URL: "http://127.0.0.1:1",
      OMO_TEST_CREDENTIAL_LOCK_HOME: home,
      OMO_TEST_RUN: "1",
    }
    const spawnOmo = async (args: readonly string[], stdinText = "") => {
      const child = Bun.spawn([process.execPath, omoEntry, "account", ...args], {
        cwd: home,
        env: baseEnv,
        stdin: new Blob([stdinText]),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return { stdout, stderr, code }
    }

    const isLinux = process.platform === "linux"
    if (isLinux) {
      const adopted = await spawnOmo(["adopt"], JSON.stringify(seeded))
      expect(adopted.code).toBe(ACCOUNT_EXIT.ok)
    }

    const checks = [
      [["--help"], ACCOUNT_EXIT.ok],
      [["-h"], ACCOUNT_EXIT.ok],
      [["export", "--help"], ACCOUNT_EXIT.ok],
      [["export", "-h"], ACCOUNT_EXIT.ok],
      [["token", "--help"], ACCOUNT_EXIT.ok],
      [["forget", "--help"], ACCOUNT_EXIT.ok],
      [["devices", "revoke", "--help"], ACCOUNT_EXIT.ok],
      [["export", "--dry-run"], ACCOUNT_EXIT.invalid],
      [["token", "--dry-run"], ACCOUNT_EXIT.invalid],
    ] as const
    const results = await Promise.all(
      checks.map(async ([args, expectedCode]) => ({ expectedCode, result: await spawnOmo(args) })),
    )
    for (const { expectedCode, result } of results) {
      expect(result.code).toBe(expectedCode)
      assertNoSecrets([result.stdout], [result.stderr])
      if (expectedCode === ACCOUNT_EXIT.ok) {
        expect(result.stdout).toContain("usage: omo account")
        expect(result.stderr).toBe("")
      } else {
        expect(result.stdout).toBe("")
        expect(result.stderr.trim().length).toBeGreaterThan(0)
      }
    }

    if (isLinux) {
      // Store is still intact after all help / invalid-flag invocations (including forget --help).
      const afterShow = await spawnOmo(["show"])
      expect(afterShow.code).toBe(ACCOUNT_EXIT.ok)
      expect(JSON.parse(afterShow.stdout.trim())).toMatchObject({
        signedIn: true,
        device: { id: seeded.device.id, name: seeded.device.name },
      })
    }
  })
})
