import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deviceServiceAssetName } from "../src/release/acquire.ts"
import { installDeviceService } from "../src/install.ts"
import type { RunCommand } from "../src/run-command.ts"
import {
  buildRelease,
  ENGINE_VERSION,
  PIN_VERSION,
  RELEASE_ORIGIN,
  releaseKey,
  serveRelease,
} from "./release-fixture.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const HOST = "linux-arm64"

const setup = (minEngine?: string, exitCode = 0, failure = "install_failed {registration}") => {
  const dir = mkdtempSync(join(tmpdir(), "dsi-"))
  chmodSync(dir, 0o700)
  dirs.push(dir)
  const key = releaseKey()
  const runs: (readonly string[])[] = []
  const run: RunCommand = async (argv) => {
    runs.push(argv)
    return { exitCode, output: exitCode === 0 ? "" : failure }
  }
  const stateDir = join(dir, "device-service")
  const options = {
    version: PIN_VERSION,
    host: HOST,
    stateDir,
    engineVersion: ENGINE_VERSION,
    origin: RELEASE_ORIGIN,
    releaseKeys: [key.publicHex],
    fetch: serveRelease(buildRelease({ key, host: HOST, ...(minEngine === undefined ? {} : { minEngine }) })).fetch,
    run,
  } as const
  return { options, runs, stateDir, key }
}

// A release as acquire leaves it under <state dir>/bin/<version>: the signed files, written as they were served.
const installRelease = (stateDir: string, files: ReadonlyMap<string, Uint8Array>, version: string): string => {
  const dir = join(stateDir, "bin", version)
  mkdirSync(dir, { recursive: true })
  for (const [name, bytes] of files) writeFileSync(join(dir, name), bytes)
  return dir
}

describe("installing the device service", () => {
  test("installs the verified release in the requested state directory rather than the user's default", async () => {
    const { options, runs, stateDir } = setup()
    expect(await installDeviceService(options)).toEqual({ ok: true })
    const releaseDir = join(stateDir, "bin", PIN_VERSION)
    expect(runs).toEqual([
      [
        join(releaseDir, deviceServiceAssetName(HOST)),
        "install-service",
        "--from",
        releaseDir,
        "--state-dir",
        stateDir,
      ],
    ])
  })

  test("a refused acquisition never runs a binary and carries the update action", async () => {
    const { options, runs } = setup("9.0.0")
    const outcome = await installDeviceService(options)
    expect(outcome).toMatchObject({ ok: false, state: "update_required" })
    expect(outcome.ok ? "" : outcome.action).toContain("Update OmO")
    expect(runs).toEqual([])
  })

  test("a failing install-service reports service_degraded with its output", async () => {
    const { options } = setup(undefined, 4)
    const outcome = await installDeviceService(options)
    expect(outcome).toMatchObject({ ok: false, state: "service_degraded" })
    expect(outcome.ok ? "" : outcome.action).toContain("install_failed {registration}")
    expect(outcome.ok ? undefined : outcome.suppressed).toBeUndefined()
  })

  // omo#15672: the background setup records this token as the failure's reason, never the output around it.
  test("a failing install-service's reason token is carried apart from its output", async () => {
    const { options } = setup(
      undefined,
      1,
      '{"kind":"install_failed","reason":"register_failed","detail":"PolicyKit1 not provided"}',
    )
    expect(await installDeviceService(options)).toMatchObject({ ok: false, reason: "register_failed" })
  })

  test("install-service's suppress_failed outcome (no reachable service manager, nothing changed) is marked suppressed", async () => {
    const { options } = setup(undefined, 1, '{"kind":"install_failed","reason":"suppress_failed"}')
    expect(await installDeviceService(options)).toMatchObject({
      ok: false,
      state: "service_degraded",
      suppressed: true,
    })
  })

  // omo#13114: an older omo never installs its older pin over a newer verified release already installed.
  describe("a newer release already installed", () => {
    test("a newer verified release refuses the install as newer_installed, downloading and running nothing", async () => {
      const { options, runs, stateDir, key } = setup()
      installRelease(stateDir, buildRelease({ key, host: HOST, version: "1.5.0" }), "1.5.0")
      const requested: string[] = []
      const outcome = await installDeviceService({
        ...options,
        fetch: async (url) => (requested.push(url), new Response("not found", { status: 404 })),
      })
      expect(outcome).toMatchObject({ ok: false, state: "newer_installed", reason: "newer_installed" })
      expect(outcome.ok ? "" : outcome.action).toContain("1.5.0")
      expect(requested).toEqual([])
      expect(runs).toEqual([])
      expect(existsSync(join(stateDir, "bin", PIN_VERSION))).toBe(false)
    })

    test("a newer verified release installed while the pin downloads refuses the install as newer_installed, running nothing", async () => {
      // given: a release roll writes a signed 1.5.0 into <state dir>/bin while this omo is still acquiring its 1.4.0 pin
      const { options, runs, stateDir, key } = setup()
      let published = false
      const fetch: typeof options.fetch = async (url) => {
        if (!published) {
          published = true
          installRelease(stateDir, buildRelease({ key, host: HOST, version: "1.5.0" }), "1.5.0")
        }
        return options.fetch(url)
      }

      // when
      const outcome = await installDeviceService({ ...options, fetch })

      // then
      expect(published).toBe(true)
      expect(outcome).toMatchObject({ ok: false, state: "newer_installed", reason: "newer_installed" })
      expect(outcome.ok ? "" : outcome.action).toContain("1.5.0")
      expect(runs).toEqual([])
    })

    test.each([
      [
        "a tampered binary",
        (key: ReturnType<typeof releaseKey>) =>
          buildRelease({ key, host: HOST, version: "1.5.0", tamperedBinary: new TextEncoder().encode("evil") }),
      ],
      [
        "another key's signature (an unsigned draft)",
        () => buildRelease({ key: releaseKey(), host: HOST, version: "1.5.0" }),
      ],
      [
        "a manifest naming another version",
        (key: ReturnType<typeof releaseKey>) => buildRelease({ key, host: HOST, version: "1.3.0" }),
      ],
    ])("a newer directory holding %s is not a verified release, so the pin installs", async (_case, files) => {
      const { options, runs, stateDir, key } = setup()
      installRelease(stateDir, files(key), "1.5.0")
      expect(await installDeviceService(options)).toEqual({ ok: true })
      expect(runs).toHaveLength(1)
    })

    test("an older or equal installed release, or a staging leftover, never stops the install", async () => {
      const { options, stateDir, key } = setup()
      installRelease(stateDir, buildRelease({ key, host: HOST, version: "1.3.0" }), "1.3.0")
      installRelease(stateDir, buildRelease({ key, host: HOST, version: "1.5.0" }), ".staging-abc")
      expect(await installDeviceService(options)).toEqual({ ok: true })
    })
  })
})
