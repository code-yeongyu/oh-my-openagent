/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findManagedChromiumPath, withManagedChromium } from "./skills/browser/scripts/managed-chromium.mjs"
import { loadOmowright } from "./skills/browser/scripts/omowright.mjs"

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const probe = `
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const platform = process.argv[1]
Object.defineProperty(process, 'platform', { value: platform })
const stopped = new Error('stopped at spawn')
const launches = []
childProcess.spawn = (binary, args) => {
  assert.equal(binary, 'chromium')
  const dirs = args.filter(arg => arg.startsWith('--user-data-dir='))
  const profile = dirs[0]?.slice('--user-data-dir='.length)
  launches.push({
    args,
    dirs,
    profile,
    mode: profile && (statSync(profile).mode & 0o777),
    prefs: profile && JSON.parse(readFileSync(join(profile, 'Default', 'Preferences'), 'utf8')),
  })
  if (profile) rmSync(profile, { recursive: true, force: true })
  throw stopped
}
syncBuiltinESMExports()
const lib = await import('omowright')
const options = { browserPath: 'chromium', browserArgs: ['--headless'] }
await assert.rejects(lib.connectPipe(options), error => error === stopped)
if (platform === 'darwin') {
  await assert.rejects(new lib.PipeCdpClient(options).ensureConnected(), error => error === stopped)
  for (const override of [
    { browserArgs: ['--user-data-dir=/existing'] },
    { browserArgs: ['--profile-directory=Default'] },
    { browserArgs: ['--use-mock-keychain'] },
  ]) {
    await assert.rejects(lib.connectPipe({ ...options, ...override }), /owns its disposable profile/)
  }
}
console.log(JSON.stringify(launches))
`

describe("managed Chromium transport policy on omowright 0.5.4+", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    test(`#given real omowright connectPipe on ${platform} #when launching headless #then darwin enforces 0700 disposable profile and --use-mock-keychain`, () => {
      const output = execFileSync("node", ["--input-type=module", "-e", probe, platform], {
        encoding: "utf8",
        cwd: import.meta.dir,
      })
      const launches = JSON.parse(output)
      expect(launches).toHaveLength(platform === "darwin" ? 2 : 1)
      for (const launch of launches) {
        expect(launch.args.filter((arg: string) => arg === "--use-mock-keychain")).toHaveLength(
          platform === "darwin" ? 1 : 0,
        )
        if (platform !== "darwin") {
          expect(launch.dirs).toHaveLength(0)
          continue
        }
        expect(launch.dirs).toHaveLength(1)
        if (process.platform !== "win32") expect(launch.mode).toBe(0o700)
        expect(launch.prefs).toMatchObject({
          credentials_enable_service: false,
          profile: { password_manager_enabled: false },
          autofill: { profile_enabled: false, credit_card_enabled: false },
        })
        expect(existsSync(launch.profile)).toBe(false)
      }
    })
  }

  test("#given real staged omowright #when loadOmowright runs #then it loads without requiring non-existent supportsManagedProfile flag", async () => {
    const loaded = await loadOmowright({})
    expect(typeof loaded.omowright.connectPipe).toBe("function")
    expect(typeof loaded.withManagedChromium).toBe("function")
    expect(typeof loaded.findManagedChromiumPath).toBe("function")
  })

  test("#given cached dori-chrome Chromium binary on a Chrome-free macOS home #when findManagedChromiumPath runs #then it resolves the newest executable and returns undefined on an empty home", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "omo-managed-chrome-"))
    tempDirs.push(fakeHome)
    expect(findManagedChromiumPath({ env: { HOME: fakeHome }, home: fakeHome, platform: "darwin" })).toBeUndefined()

    const olderBin = join(
      fakeHome,
      ".cache",
      "dori-chrome",
      "chrome",
      "mac_arm-158.0.8000.1",
      "chrome-mac-arm64",
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    )
    const newerBin = join(
      fakeHome,
      ".cache",
      "dori-chrome",
      "chrome",
      "mac_arm-159.0.8154.112",
      "chrome-mac-arm64",
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    )
    for (const bin of [olderBin, newerBin]) {
      mkdirSync(join(bin, ".."), { recursive: true })
      writeFileSync(bin, "#!/bin/sh\n")
    }

    expect(findManagedChromiumPath({ env: { HOME: fakeHome }, home: fakeHome, platform: "darwin" })).toBe(newerBin)
  })

  test("#given callback failure #when withManagedChromium runs #then dialogPolicy is accepted and browser closes", async () => {
    let closed = false
    const connect = async (options: unknown) => {
      expect(options).toEqual({
        browserPath: "chromium",
        browserArgs: ["--headless"],
        dialogPolicy: { accept: true },
      })
      return {
        close: async () => {
          closed = true
        },
      }
    }
    await expect(
      withManagedChromium(connect, "chromium", async () => {
        throw new Error("navigation failed")
      }),
    ).rejects.toThrow("navigation failed")
    expect(closed).toBe(true)
  })
})
