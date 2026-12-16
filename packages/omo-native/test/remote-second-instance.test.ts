import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { connectDeviceService, deviceServiceUnitNames } from "../../device-service-core/src/index.ts"
import { SessionHostLaunch, systemdSessionHostUnit } from "../../device-service-core/src/cold-wake/session-host-unit.ts"
import { startFakeOwner } from "../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { defaultWorld } from "../../device-service-core/test/local-api/conformance/world.ts"
import { sessionHostUnitPath } from "../device-service-diagnostics"
import { runLoginSetup } from "../remote-bootstrap"
import { coldWakeSetup } from "../remote-cold-wake"
import { localRemoteDependencies } from "../remote-local"
import { owners, privateDir, run, SIGNED_IN, testBootstrap, useRemoteCliCleanup } from "./remote-cli-harness"

// omo#16914: a second device service instance for one user (its own OMO_DEVICE_SERVICE_STATE_DIR and
// OMO_SERVICE_API_URL) beside the default one. Signing in for the second instance sets up that instance's units only,
// and each instance's `omo remote` talks to its own device service. The service manager is a `systemctl` stand-in on
// PATH over a scratch home, so no real unit and no real service is ever touched.

useRemoteCliCleanup()

let savedPath: string | undefined
let savedStateDir: string | undefined
beforeEach(() => {
  savedPath = process.env.PATH
  savedStateDir = process.env.OMO_DEVICE_SERVICE_STATE_DIR
})
afterEach(() => {
  process.env.PATH = savedPath
  if (savedStateDir === undefined) delete process.env.OMO_DEVICE_SERVICE_STATE_DIR
  else process.env.OMO_DEVICE_SERVICE_STATE_DIR = savedStateDir
})

/** A `systemctl --user` that records every call and reports a unit file under `unitDir` as loaded and enabled. */
function serviceManagerStandIn(unitDir: string): { readonly calls: () => string[] } {
  const bin = privateDir()
  const log = join(bin, "calls.log")
  writeFileSync(
    join(bin, "systemctl"),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"-p LoadState --value"*) if [ -f '${unitDir}'/"$3" ]; then echo loaded; else echo not-found; fi ;;
  *"-p Environment --value"*) echo ;;
  *UnitFileState*) printf 'UnitFileState=enabled\\nActiveState=active\\n' ;;
esac
exit 0
`,
  )
  chmodSync(join(bin, "systemctl"), 0o755)
  process.env.PATH = `${bin}:${savedPath ?? ""}`
  return { calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) }
}

/** An omo whose `daemon status` finds no host running, so installing a unit never drains one. */
function omoWithNoHost(): string {
  const omo = join(privateDir(), "omo")
  writeFileSync(omo, "#!/bin/sh\nexit 3\n")
  chmodSync(omo, 0o755)
  return omo
}

const filesUnder = (dir: string): Record<string, string> => {
  const files: Record<string, string> = {}
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const path = join(dir, name)
    if (statSync(path).isFile()) files[path] = readFileSync(path, "utf8")
  }
  return files
}

describe.skipIf(process.platform !== "linux")("a second device service instance beside the default one", () => {
  test("signing in for the second instance sets up its own units and leaves the default's untouched", async () => {
    const home = privateDir()
    const unitDir = join(home, ".config", "systemd", "user")
    const defaultUnits = deviceServiceUnitNames(join(home, ".omo", "device-service"), { platform: "linux", home })
    const ownerB = await startFakeOwner({ stateDir: privateDir(), world: defaultWorld() })
    owners.push(ownerB)
    const units = deviceServiceUnitNames(ownerB.stateDir, { platform: "linux", home })
    expect(units.instanceId).toMatch(/^[0-9a-f]{12}$/)

    // The default instance A: its device service unit, its session host unit and its cold-wake drop-in.
    mkdirSync(join(unitDir, `${defaultUnits.relaydSystemdUnit}.d`), { recursive: true })
    writeFileSync(
      join(unitDir, defaultUnits.relaydSystemdUnit),
      'Environment="OMO_SERVICE_API_URL=https://a.example/"\n',
    )
    const launchA = SessionHostLaunch.from({
      omoBin: "/opt/omo",
      execPath: "/opt/omo",
      agentDir: join(home, ".omo/agent"),
    })
    writeFileSync(join(unitDir, defaultUnits.sessionHostSystemdUnit), systemdSessionHostUnit(launchA))
    writeFileSync(join(unitDir, `${defaultUnits.relaydSystemdUnit}.d`, "50-omo-cold-wake.conf"), "[Service]\n")
    // Instance B's device service, as its installer registered it.
    writeFileSync(join(unitDir, units.relaydSystemdUnit), 'Environment="OMO_SERVICE_API_URL=https://b.example/"\n')
    const before = filesUnder(unitDir)
    const manager = serviceManagerStandIn(unitDir)

    const agentDirB = join(privateDir(), "agent")
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      OMO_DEVICE_SERVICE_STATE_DIR: ownerB.stateDir,
      OMO_SERVICE_API_URL: "https://b.example/",
    }
    const lines: string[] = []
    const outcome = await runLoginSetup(
      {
        accountShow: async () => SIGNED_IN,
        stateDir: ownerB.stateDir,
        connect: () => connectDeviceService({ version: "5.1.52", stateDir: ownerB.stateDir }),
        output: (line) => lines.push(line),
        error: (line) => lines.push(`stderr: ${line}`),
      },
      testBootstrap(),
      {
        coldWake: coldWakeSetup({ binaryPath: omoWithNoHost(), agentDir: agentDirB, platform: "linux", env, home }),
        linkDevice: async () => "linked",
        optOut: { read: () => false, record: () => {}, clear: () => {} },
      },
      () => {},
    )

    expect([outcome, lines.filter((line) => line.startsWith("stderr:"))]).toEqual(["on", []])
    // The launchers' pinned cold start reads the very unit the sign-in wrote for this instance.
    expect(sessionHostUnitPath(env, "linux", home)).toBe(join(unitDir, units.sessionHostSystemdUnit))
    const unitB = readFileSync(join(unitDir, units.sessionHostSystemdUnit), "utf8")
    expect(unitB).toContain(`Environment="OMO_DEVICE_SERVICE_STATE_DIR=${ownerB.stateDir}"`)
    expect(unitB).toContain('Environment="OMO_SERVICE_API_URL=https://b.example/"')
    expect(unitB).toContain(`Environment="OMO_CODING_AGENT_DIR=${agentDirB}"`)
    expect(existsSync(join(unitDir, `${units.relaydSystemdUnit}.d`, "50-omo-cold-wake.conf"))).toBe(true)
    const after = filesUnder(unitDir)
    for (const [path, text] of Object.entries(before)) expect([path, after[path]]).toEqual([path, text])
    const named = new Set([defaultUnits.relaydSystemdUnit, defaultUnits.sessionHostSystemdUnit])
    expect(manager.calls().filter((call) => call.split(" ").some((arg) => named.has(arg)))).toEqual([])
    expect(manager.calls()).toContain(`--user restart ${units.relaydSystemdUnit}`)
  })

  test("while both run, each instance's omo remote lists the devices of its own account service", async () => {
    const world = (label: string) => {
      const base = defaultWorld()
      return { ...base, devices: base.devices.map((device) => ({ ...device, label: `${label} ${device.label}` })) }
    }
    const ownerA = await startFakeOwner({ stateDir: privateDir(), world: world("A") })
    const ownerB = await startFakeOwner({ stateDir: privateDir(), world: world("B") })
    owners.push(ownerA, ownerB)

    const listed = async (stateDir: string) => {
      process.env.OMO_DEVICE_SERVICE_STATE_DIR = stateDir
      const resolved = localRemoteDependencies().stateDir
      const { code, out } = await run(["devices", "--json"], resolved)
      return { resolved, code, out: out.join("\n") }
    }
    const a = await listed(ownerA.stateDir)
    const b = await listed(ownerB.stateDir)

    expect([a.resolved, b.resolved]).toEqual([ownerA.stateDir, ownerB.stateDir])
    expect([a.code, b.code]).toEqual([0, 0])
    expect(a.out).toContain("A Studio")
    expect(a.out).not.toContain("B Studio")
    expect(b.out).toContain("B Studio")
    expect(b.out).not.toContain("A Studio")
  })
})
