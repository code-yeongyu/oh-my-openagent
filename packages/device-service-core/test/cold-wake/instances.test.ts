import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  installColdWake,
  installedSessionHostRuntimeVersions,
  readColdWake,
  refreshColdWake,
  uninstallColdWake,
} from "../../src/cold-wake/index.ts"
import {
  callsNaming,
  type Instance,
  removeInstanceHomes,
  sharedLaunchd,
  sharedSystemd,
  snapshot,
} from "./instance-fakes.ts"

// omo#16914: a second device service instance (its own state dir and account service) beside the user's default one.
// Every lifecycle step of one instance - install, refresh, readback, uninstall - writes and calls only its own units:
// the other's unit files, table, service URL and running state stay as they were, in either order.

afterEach(removeInstanceHomes)

const INSTALLED = { kind: "installed", serviceRestarted: true } as const
const REMOVED = { kind: "removed", serviceRestarted: true } as const

async function lifecycle(instance: Instance) {
  const install = await installColdWake(instance.host, instance.launch)
  const refresh = await refreshColdWake(instance.host, {
    runtime: instance.launch.argv[0]?.replace("5.1.1", "5.1.2") ?? "",
    isOlder: () => true,
    agentDir: instance.launch.env.find(([key]) => key === "OMO_CODING_AGENT_DIR")?.[1] ?? "",
  })
  const read = await readColdWake(instance.host, instance.launch)
  const uninstall = await uninstallColdWake(instance.host, instance.launch)
  return { install, refresh, read, uninstall }
}

describe("Linux: two device service instances of one user", () => {
  for (const [first, second] of [
    ["a", "b"],
    ["b", "a"],
  ] as const) {
    test(`${second}'s whole lifecycle leaves ${first} running with its own units, table and service URL`, async () => {
      const fake = sharedSystemd()
      const kept = fake[first]
      const other = fake[second]
      expect(await installColdWake(kept.host, kept.launch)).toEqual(INSTALLED)
      const before = snapshot(fake.unitDir)
      const mark = fake.runs.length

      const steps = await lifecycle(other)

      expect(steps.install).toEqual(INSTALLED)
      expect(steps.refresh).toEqual({ kind: "installed", serviceRestarted: false })
      expect(steps.read.sessionHost.unit).toBe(other.units.sessionHostSystemdUnit)
      expect(steps.read.deviceService).toEqual({ unit: other.units.relaydSystemdUnit, state: "running" })
      expect(steps.uninstall).toEqual(REMOVED)
      const after = snapshot(fake.unitDir)
      const own = [kept.units.relaydSystemdUnit, `${kept.units.relaydSystemdUnit}.d`, kept.units.sessionHostSystemdUnit]
      const keptFiles = Object.keys(before).filter((path) => path.split(/[\\/]/).some((part) => own.includes(part)))
      expect(keptFiles.length).toBe(3)
      for (const path of keptFiles) expect([path, after[path]]).toEqual([path, before[path]])
      expect(readFileSync(join(fake.unitDir, kept.units.relaydSystemdUnit), "utf8")).toContain(kept.api)
      expect(callsNaming(fake.runs, mark, kept.units)).toEqual([])
      expect(fake.states.get(kept.units.sessionHostSystemdUnit)).toEqual({ enabled: true, active: true })
      expect(fake.states.get(kept.units.relaydSystemdUnit)).toEqual({ enabled: true, active: true })
      expect((await readColdWake(kept.host, kept.launch)).coldWakeEntry).toBe(true)
    })
  }

  test("the second instance's session host unit names its state dir and account service, and a refresh keeps both", async () => {
    const { unitDir, b } = sharedSystemd()
    await installColdWake(b.host, b.launch)
    const unit = join(unitDir, b.units.sessionHostSystemdUnit)
    const expectInstanceEnv = () => {
      const text = readFileSync(unit, "utf8")
      expect(text).toContain(`Environment="OMO_DEVICE_SERVICE_STATE_DIR=${b.stateDir}"`)
      expect(text).toContain(`Environment="OMO_SERVICE_API_URL=${b.api}"`)
    }
    expectInstanceEnv()
    await refreshColdWake(b.host, {
      runtime: b.launch.argv[0]?.replace("5.1.1", "5.1.2") ?? "",
      isOlder: () => true,
      agentDir: b.launch.env[0]?.[1] ?? "",
    })
    // The unit quotes the host-joined path, so a Windows host writes escaped backslashes.
    expect(readFileSync(unit, "utf8")).toMatch(/binary-runtime[\\/]+5\.1\.2[\\/]+omo/)
    expectInstanceEnv()
  })

  test("a runtime prune keeps the runtime every instance's session host unit names, and nothing else's", async () => {
    const { unitDir, a, b } = sharedSystemd()
    await installColdWake(a.host, a.launch)
    await installColdWake(b.host, b.launch)
    const unitB = join(unitDir, b.units.sessionHostSystemdUnit)
    writeFileSync(unitB, readFileSync(unitB, "utf8").replace("5.1.1", "5.1.0"))
    writeFileSync(
      join(unitDir, "omo-session-host-notaninstance.service"),
      readFileSync(unitB, "utf8").replace("5.1.0", "4.0.0"),
    )
    expect([...installedSessionHostRuntimeVersions(a.host)].sort()).toEqual(["5.1.0", "5.1.1"])
  })

  test("the default instance keeps today's unit names and a unit with no instance variables", async () => {
    const { unitDir, a } = sharedSystemd()
    await installColdWake(a.host, a.launch)
    expect(existsSync(join(unitDir, "omo-session-host.service"))).toBe(true)
    expect(existsSync(join(unitDir, "omo-relay-daemon.service.d", "50-omo-cold-wake.conf"))).toBe(true)
    const text = readFileSync(join(unitDir, "omo-session-host.service"), "utf8")
    expect(text).not.toContain("OMO_DEVICE_SERVICE_STATE_DIR")
    expect(text).not.toContain("OMO_SERVICE_API_URL")
  })
})

describe("macOS: two device service instances of one user", () => {
  for (const [first, second] of [
    ["a", "b"],
    ["b", "a"],
  ] as const) {
    test(`${second}'s whole lifecycle leaves ${first}'s jobs, plists and table untouched`, async () => {
      const fake = sharedLaunchd()
      const kept = fake[first]
      const other = fake[second]
      expect(await installColdWake(kept.host, kept.launch)).toEqual(INSTALLED)
      const keptRelayd = join(fake.agents, `${kept.units.relaydLaunchdLabel}.plist`)
      const before = { files: snapshot(fake.agents), table: fake.tables.get(keptRelayd) }
      const mark = fake.runs.length

      const steps = await lifecycle(other)

      expect([steps.install, steps.uninstall]).toEqual([INSTALLED, REMOVED])
      expect(steps.read.deviceService).toEqual({ unit: other.units.relaydLaunchdLabel, state: "running" })
      const after = snapshot(fake.agents)
      for (const label of [kept.units.relaydLaunchdLabel, kept.units.sessionHostLaunchdLabel]) {
        const path = join(fake.agents, `${label}.plist`)
        expect([path, after[path]]).toEqual([path, before.files[path]])
      }
      expect(fake.tables.get(keptRelayd)).toBe(before.table)
      expect(callsNaming(fake.runs, mark, kept.units)).toEqual([])
      expect([...fake.loaded].filter((label) => label.startsWith("ai.omo.")).sort()).toEqual(
        [kept.units.relaydLaunchdLabel, kept.units.sessionHostLaunchdLabel, other.units.relaydLaunchdLabel].sort(),
      )
    })
  }
})
