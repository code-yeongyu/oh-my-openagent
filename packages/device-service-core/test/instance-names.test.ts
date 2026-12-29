import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { deviceServiceInstanceId, deviceServiceUnitNames } from "../src/instance-names.ts"
import { defaultDeviceServiceStateDirs } from "../src/state-dir.ts"

// omo#16914: a device service instance is identified by its state dir. The default dir keeps today's names; any other
// absolute dir gets the suffix <id> = the first 12 lowercase hex characters of sha256 over the UTF-8 bytes of the
// normalized absolute path. The vectors below are shared with the device service and the desktop app.

const homes: string[] = []
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const LEGACY = {
  instanceId: undefined,
  relaydLaunchdLabel: "ai.omo.relay-daemon",
  relaydSystemdUnit: "omo-relay-daemon.service",
  sessionHostLaunchdLabel: "ai.omo.session-host",
  sessionHostSystemdUnit: "omo-session-host.service",
  windowsRelayTask: "RelayDaemon",
}

const suffixed = (id: string) => ({
  instanceId: id,
  relaydLaunchdLabel: `ai.omo.relay-daemon.${id}`,
  relaydSystemdUnit: `omo-relay-daemon-${id}.service`,
  sessionHostLaunchdLabel: `ai.omo.session-host.${id}`,
  sessionHostSystemdUnit: `omo-session-host-${id}.service`,
  windowsRelayTask: `RelayDaemon-${id}`,
})

const linux = (home: string) => ({ platform: "linux" as const, env: {}, home })

describe("deviceServiceInstanceId (shared vectors)", () => {
  test.each([
    ["/srv/omo-instances/a/device-service", "d06460481308"],
    ["/srv/omo-instances/b/device-service", "09821e9de902"],
    ["/srv/relocated/device-service", "fa1d5915a2ba"],
    ["/srv/dori/계정/device-service", "b35dd83dae45"],
  ])("sha256 of %s", (dir, id) => {
    expect(deviceServiceInstanceId(dir, "linux")).toBe(id)
  })

  test("a Windows path hashes its own spelling", () => {
    expect(deviceServiceInstanceId("D:\\Dori\\device-service", "win32")).toBe("56ff7cc50113")
  })

  test("the hash input is normalized: a trailing separator or a dot segment names the same dir", () => {
    const id = deviceServiceInstanceId("/srv/omo-instances/a/device-service", "linux")
    expect(deviceServiceInstanceId("/srv/omo-instances/a/device-service/", "linux")).toBe(id)
    expect(deviceServiceInstanceId("/srv/omo-instances/a/./x/../device-service", "linux")).toBe(id)
    expect(deviceServiceInstanceId("D:\\Dori\\device-service\\", "win32")).toBe("56ff7cc50113")
  })
})

describe("deviceServiceUnitNames", () => {
  test("the built-in default state dir keeps today's names, however it is spelled", () => {
    const home = "/home/u"
    expect(deviceServiceUnitNames("/home/u/.omo/device-service", linux(home))).toEqual(LEGACY)
    expect(deviceServiceUnitNames("/home/u/.omo/device-service/", linux(home))).toEqual(LEGACY)
  })

  test("the default named explicitly through OMO_DEVICE_SERVICE_STATE_DIR is still the default", () => {
    const env = { OMO_DEVICE_SERVICE_STATE_DIR: "/home/u/.omo/device-service" }
    expect(deviceServiceUnitNames("/home/u/.omo/device-service", { platform: "linux", env, home: "/home/u" })).toEqual(
      LEGACY,
    )
  })

  test("a state dir device-service.location.json names keeps today's names, and so does the built-in default", () => {
    const home = mkdtempSync(join(tmpdir(), "dsn-home-"))
    homes.push(home)
    // The location file is read from this host's filesystem, so the layout is this host's platform.
    const host = { platform: process.platform, env: {}, home }
    const [builtIn] = defaultDeviceServiceStateDirs(host.platform, host.env, home)
    if (builtIn === undefined) throw new Error("no built-in default state dir")
    const relocated = join(home, "relocated", "device-service")
    mkdirSync(relocated, { recursive: true })
    mkdirSync(dirname(builtIn), { recursive: true })
    writeFileSync(
      join(dirname(builtIn), "device-service.location.json"),
      JSON.stringify({ v: 1, state_dir: relocated }),
    )
    expect(deviceServiceUnitNames(relocated, host)).toEqual(LEGACY)
    expect(deviceServiceUnitNames(builtIn, host)).toEqual(LEGACY)
    const other = join(home, "other", "device-service")
    expect(deviceServiceUnitNames(other, host)).toEqual(suffixed(deviceServiceInstanceId(other, host.platform)))
  })

  test("any other absolute state dir gets the instance suffix on every name", () => {
    expect(deviceServiceUnitNames("/srv/omo-instances/a/device-service", linux("/home/u"))).toEqual(
      suffixed("d06460481308"),
    )
  })

  test("two scratch state dirs produce disjoint unit names, both disjoint from the default's", () => {
    const names = [
      deviceServiceUnitNames("/home/u/.omo/device-service", linux("/home/u")),
      deviceServiceUnitNames("/srv/omo-instances/a/device-service", linux("/home/u")),
      deviceServiceUnitNames("/srv/omo-instances/b/device-service", linux("/home/u")),
    ]
    const all = names.flatMap(({ instanceId: _, ...units }) => Object.values(units))
    expect(new Set(all).size).toBe(all.length)
  })

  test("Windows: %LOCALAPPDATA%\\OmO\\device-service is the default; another dir suffixes the task", () => {
    const options = { platform: "win32" as const, env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" } }
    expect(deviceServiceUnitNames("C:\\Users\\u\\AppData\\Local\\OmO\\device-service", options).windowsRelayTask).toBe(
      "RelayDaemon",
    )
    expect(deviceServiceUnitNames("D:\\Dori\\device-service", options).windowsRelayTask).toBe(
      "RelayDaemon-56ff7cc50113",
    )
  })
})
