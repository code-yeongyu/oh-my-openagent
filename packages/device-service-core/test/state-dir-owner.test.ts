import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deviceServiceOwnerRuns } from "../src/state-dir-owner.ts"

// omo#15963: relayd's own process holds a state dir only when owner.info names a live pid whose image is the device
// service. A pid the system reused for another program must not keep a needed reinstall away forever.
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const stateDir = (owner?: object): string => {
  const dir = mkdtempSync(join(tmpdir(), "dso-"))
  dirs.push(dir)
  if (owner !== undefined) writeFileSync(join(dir, "owner.info"), JSON.stringify(owner))
  return dir
}

const OWNER = { pid: 4242, owner: "service", version: "0.1.51" }
const alive = (pid: number) => pid === 4242
const image = (name: string | undefined) => () => name

describe("relayd's own process holds the state dir (omo#15963)", () => {
  test("a live pid running the device service holds it, matched by image name on Windows", () => {
    const exe = "C:\\Users\\q\\AppData\\Local\\OmO\\device-service\\bin\\0.1.51\\omo-device-service.exe"
    expect(deviceServiceOwnerRuns(stateDir({ ...OWNER, exe }), "win32", image("OMO-DEVICE-SERVICE.EXE"), alive)).toBe(
      true,
    )
    expect(deviceServiceOwnerRuns(stateDir(OWNER), "win32", image("omo-device-service.exe"), alive)).toBe(true)
    expect(
      deviceServiceOwnerRuns(stateDir(OWNER), "linux", image("/home/q/.omo/ds/bin/0.1.51/omo-device-service"), alive),
    ).toBe(true)
  })

  test("a live pid the system reused for another program does not", () => {
    expect(deviceServiceOwnerRuns(stateDir(OWNER), "win32", image("chrome.exe"), alive)).toBe(false)
  })

  test.skipIf(process.platform !== "win32")("Windows reads and checks the live PID's actual process image", () => {
    const owner = { ...OWNER, pid: process.pid }
    expect(deviceServiceOwnerRuns(stateDir({ ...owner, exe: process.execPath }))).toBe(true)
    expect(deviceServiceOwnerRuns(stateDir({ ...owner, exe: "different-service.exe" }))).toBe(false)
  })

  test("an exited process, an unreadable image, a removed program or no record does not", () => {
    expect(
      deviceServiceOwnerRuns(stateDir({ ...OWNER, pid: 7 }), "win32", image("omo-device-service.exe"), alive),
    ).toBe(false)
    expect(deviceServiceOwnerRuns(stateDir(OWNER), "win32", image(undefined), alive)).toBe(false)
    expect(deviceServiceOwnerRuns(stateDir(OWNER), "linux", image("/x/omo-device-service (deleted)"), alive)).toBe(
      false,
    )
    expect(deviceServiceOwnerRuns(stateDir(), "win32", image("omo-device-service.exe"), alive)).toBe(false)
  })
})
