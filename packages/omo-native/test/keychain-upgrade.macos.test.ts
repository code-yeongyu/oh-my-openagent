import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs"
import { join } from "node:path"
import { fakeApi, grant, minted } from "../../account-core/src/test-support"
import { buildKeychainHelper } from "../keychain-helper/build"
import {
  HARNESS_SETUP_TIMEOUT_MS,
  type Harness,
  harnessLifecycle,
  isDarwin,
  userSearchList,
} from "./keychain-helper.test-support"

const digest = (path: string) => new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex")
const sign = (binary: string) =>
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "org.example.omo-keychain-test", binary])

describe.skipIf(!isDarwin)("compiled account commands on an ephemeral macOS keychain (#17302, #17021)", () => {
  const lifecycle = harnessLifecycle()
  let harness: Harness
  let home: string | undefined
  let before: string
  let firstDigest: string
  let secondDigest: string
  const at = (name: string) => join(harness.dir, name)
  const fixedPath = () => join(home ?? "", "Library", "Application Support", "omo", "keychain-helper", "omo-keychain")

  beforeAll(async () => {
    before = await userSearchList()
    harness = await lifecycle.setup()
    // Keep HOME independent of the test harness's temporary directory, even on a runner with TMPDIR unset.
    home = mkdtempSync(join(process.cwd(), ".omo-keychain-home-"))
    mkdirSync(at("scratch"), { mode: 0o700 })
    // Change the shipped bytes without changing the running slice's ad-hoc signing identity. A thin -> universal
    // upgrade isolates the ACL path regression without a release signing key or a more permissive Keychain ACL.
    const other = at("other-arch")
    await buildKeychainHelper({
      output: other,
      flavor: "test",
      architectures: [process.arch === "arm64" ? "x86_64" : "arm64"],
    })
    sign(harness.helper)
    sign(other)
    execFileSync("/usr/bin/lipo", ["-create", harness.helper, other, "-output", at("upgrade")])
    firstDigest = digest(harness.helper)
    secondDigest = digest(at("upgrade"))
    expect(firstDigest).not.toBe(secondDigest)
    for (const [build, hash] of [
      ["first", firstDigest],
      ["second", secondDigest],
    ] as const) {
      execFileSync(
        process.execPath,
        [
          "build",
          "--compile",
          join(import.meta.dir, "fixtures/keychain-upgrade/entry.ts"),
          "--define",
          `process.env.FIXTURE_BUILD=${JSON.stringify(build)}`,
          "--define",
          `process.env.FIXTURE_DIGEST=${JSON.stringify(hash)}`,
          "--outfile",
          at(build),
        ],
        { timeout: HARNESS_SETUP_TIMEOUT_MS },
      )
    }
  }, 3 * HARNESS_SETUP_TIMEOUT_MS)

  afterAll(async () => {
    if (home !== undefined) rmSync(home, { recursive: true, force: true })
    const disposed = await lifecycle.dispose()
    expect(disposed !== undefined && existsSync(disposed.keychain)).toBe(false)
    expect(await userSearchList()).toBe(before)
  })

  const run = async (api: string, action: "sign-in" | "show", temp?: string) => {
    if (home === undefined) throw new Error("test home was not created")
    const child = Bun.spawn([at("omo"), "account", action, ...(action === "sign-in" ? ["--stdin"] : [])], {
      cwd: harness.dir,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        FIXTURE_API: api,
        OMO_TEST_RUN: "1",
        NO_PROXY: "127.0.0.1",
        ...(temp === undefined ? {} : { TMPDIR: temp }),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    if (action === "sign-in") child.stdin.write(JSON.stringify({ deviceCode: minted }) + "\n")
    child.stdin.end()
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exit !== 0) throw new Error(`account ${action} exited ${exit}: ${stderr}`)
    const result = JSON.parse(stdout)
    expect(result.verbs).not.toContain("approve")
    return result
  }

  function install(build: "first" | "second") {
    copyFileSync(at(build), at("omo.next"))
    copyFileSync(build === "first" ? harness.helper : at("upgrade"), at("helper.next"))
    renameSync(at("omo.next"), at("omo"))
    renameSync(at("helper.next"), at("omo-keychain"))
  }

  const issuer = () =>
    fakeApi((req) => {
      const path = new URL(req.url).pathname
      if (path === "/v1/health") return Response.json({ ok: true })
      if (path === "/v1/device/token") return Response.json(grant)
      return new Response(null, { status: 404 })
    })

  test("sign in, replace both binaries, then account show still reads the same device without UI", async () => {
    const api = issuer()
    install("first")
    const login = await run(api, "sign-in", at("scratch"))
    expect(login).toMatchObject({ build: "first", code: 0, event: "signed_in", deviceId: grant.device.id })
    expect(login.verbs).toContain("write")
    expect(digest(login.path)).toBe(firstDigest)
    install("second")
    const shown = await run(api, "show", at("scratch"))
    expect(digest(shown.path)).toBe(secondDigest)
    if (shown.path !== login.path)
      throw new Error(`KEYCHAIN_PATH_CHANGED_AFTER_UPGRADE (account show signedIn: ${shown.signedIn === true})`)
    expect(shown).toMatchObject({
      build: "second",
      path: fixedPath(),
      code: 0,
      signedIn: true,
      deviceId: grant.device.id,
    })
    expect(shown.verbs).toEqual(["read"])
  })

  test("unset TMPDIR and a pre-existing shared pin directory never select a temporary helper", async () => {
    expect(await harness.fixture("purge")).toContain("status 0")
    const api = issuer()
    install("second")
    const shared = at("shared")
    mkdirSync(shared, { mode: 0o700 })
    mkdirSync(join(shared, "omo-keychain-stable"), { mode: 0o500 })
    expect(await run(api, "sign-in", shared)).toMatchObject({ code: 0, event: "signed_in", path: fixedPath() })
    for (const temp of [undefined, shared]) {
      expect(await run(api, "show", temp)).toMatchObject({
        path: fixedPath(),
        code: 0,
        signedIn: true,
        deviceId: grant.device.id,
      })
    }
    expect(readdirSync(join(shared, "omo-keychain-stable"))).toEqual([])
  })
})
