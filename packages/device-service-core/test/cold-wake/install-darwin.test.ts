import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"

import { type ColdWakeHost, installColdWake, uninstallColdWake } from "../../src/cold-wake/index.ts"
import { actions, fakeLaunchd, LABEL_PLIST, LAUNCH, OMO, RELAYD_JOB, removeTempHomes } from "./cold-wake-fakes.ts"

// omo#13594 on macOS: the session host is a LaunchAgent, and the device service's table lives in its own plist, so a
// table change reloads that job with a bootout and a bootstrap. The fake keeps the state launchd and plutil would keep.

afterEach(removeTempHomes)

const relaydBootstraps = (runs: readonly string[]) =>
  runs.filter((r) => r.startsWith("launchctl bootstrap") && r.endsWith("ai.omo.relay-daemon.plist"))

describe("cold wake on macOS", () => {
  test("loads the LaunchAgent (it runs at load), writes the entry into the device service's plist and reloads that job", async () => {
    const { host, home, runs, state, relayd } = fakeLaunchd()
    expect(await installColdWake(host, LAUNCH)).toEqual({ kind: "installed", serviceRestarted: true })
    const plist = LABEL_PLIST(home, "ai.omo.session-host")
    expect(readFileSync(plist, "utf8")).toContain("<string>ai.omo.session-host</string>")
    expect(JSON.parse(state.table ?? "")).toEqual({ omo: { launchd: "ai.omo.session-host", senders: [] } })
    expect(runs.slice(0, 10)).toEqual([
      "launchctl bootout gui/501/ai.omo.session-host",
      "launchctl enable gui/501/ai.omo.session-host",
      `launchctl bootstrap gui/501 ${plist}`,
      `plutil -extract EnvironmentVariables.OMO_RELAYD_SERVICES raw -o - ${relayd}`,
      `plutil -extract EnvironmentVariables xml1 -o - ${relayd}`,
      `plutil -replace EnvironmentVariables.OMO_RELAYD_SERVICES -string ${state.table} ${relayd}`,
      `launchctl print ${RELAYD_JOB}`,
      `launchctl bootout ${RELAYD_JOB}`,
      `launchctl print ${RELAYD_JOB}`,
      `launchctl bootstrap gui/501 ${relayd}`,
    ])
    // Then it reads the plist's table back while the restart settles.
    expect(new Set(runs.slice(10))).toEqual(
      new Set([`plutil -extract EnvironmentVariables.OMO_RELAYD_SERVICES raw -o - ${relayd}`]),
    )
    expect(state.jobs.get(RELAYD_JOB)).not.toBe("100")
  })

  test("a second install runs the loaded job's ensure again and checks the entry", async () => {
    const { host, runs, relayd } = fakeLaunchd()
    await installColdWake(host, LAUNCH)
    runs.length = 0
    expect(await installColdWake(host, LAUNCH)).toEqual({ kind: "installed", serviceRestarted: false })
    expect(runs).toEqual([
      "launchctl print gui/501/ai.omo.session-host",
      "launchctl kickstart gui/501/ai.omo.session-host",
      `plutil -extract EnvironmentVariables.OMO_RELAYD_SERVICES raw -o - ${relayd}`,
    ])
  })

  test("re-applies the entry a device service update dropped from its plist", async () => {
    const { host, state } = fakeLaunchd()
    await installColdWake(host, LAUNCH)
    state.table = undefined
    expect(await installColdWake(host, LAUNCH)).toEqual({ kind: "installed", serviceRestarted: true })
    expect(JSON.parse(state.table ?? "")).toEqual({ omo: { launchd: "ai.omo.session-host", senders: [] } })
  })

  test("retries a bootstrap that races the bootout before it succeeds", async () => {
    const { host, runs } = fakeLaunchd({ bootstrapFailures: 2 })
    expect(await installColdWake(host, LAUNCH)).toEqual({ kind: "installed", serviceRestarted: true })
    expect(runs.filter((r) => r.includes("bootstrap gui/501") && r.includes("session-host"))).toHaveLength(3)
  })

  // omo#14069: OmO Desktop reinstalls the device service when it stops: its installer rewrites the plist from its own
  // environment and loads the job, before or after omo's bootstrap. A bootstrap of the job it loaded can only fail with
  // EIO 5, and a plist that lost the table leaves the device without cold wake.
  test.each([
    { at: "bootout", keepsTable: true, outcome: { kind: "installed", serviceRestarted: true }, bootstraps: 0 },
    { at: "bootout", keepsTable: false, outcome: { kind: "service_replaced" }, bootstraps: 0 },
    { at: "bootstrap", keepsTable: true, outcome: { kind: "installed", serviceRestarted: true }, bootstraps: 1 },
    { at: "bootstrap", keepsTable: false, outcome: { kind: "service_replaced" }, bootstraps: 1 },
    { at: "settle", keepsTable: true, outcome: { kind: "installed", serviceRestarted: true }, bootstraps: 1 },
    { at: "settle", keepsTable: false, outcome: { kind: "service_replaced" }, bootstraps: 1 },
  ] as const)(
    "a device service job another writer loads at our $at is judged by its plist (table kept: $keepsTable), never re-bootstrapped",
    async ({ at, keepsTable, outcome, bootstraps }) => {
      const { host, runs } = fakeLaunchd({ interloper: { at, keepsTable } })
      expect(await installColdWake(host, LAUNCH)).toEqual(outcome)
      expect(relaydBootstraps(runs)).toHaveLength(bootstraps)
    },
  )

  // A writer that parses and re-emits the table keeps omo's entry but not its bytes: the entry decides, not the string.
  test.each(["bootout", "bootstrap", "settle"] as const)(
    "a device service job another writer loads at our %s with the entry kept in a re-serialized table installs",
    async (at) => {
      const { host, state } = fakeLaunchd({ interloper: { at, keepsTable: true, rewrites: true } })
      expect(await installColdWake(host, LAUNCH)).toEqual({ kind: "installed", serviceRestarted: true })
      expect(JSON.parse(state.table ?? "").omo).toEqual({ launchd: "ai.omo.session-host", senders: [] })
    },
  )

  test("an uninstall whose table another writer re-serializes with its own entry at the settle is removed", async () => {
    const { host, state, arm } = fakeLaunchd()
    await installColdWake(host, LAUNCH)
    arm({ at: "settle", keepsTable: true, rewrites: true })
    expect(await uninstallColdWake(host, LAUNCH)).toEqual({ kind: "removed", serviceRestarted: true })
    expect(Object.keys(JSON.parse(state.table ?? ""))).toEqual(["other"])
  })

  test("waits for the booted-out device service job to leave before it bootstraps it again", async () => {
    const { host, runs } = fakeLaunchd({ lingerPrints: 3 })
    expect(await installColdWake(host, LAUNCH)).toEqual({ kind: "installed", serviceRestarted: true })
    const relaydRuns = runs.filter((r) => r.startsWith("launchctl") && r.includes("relay-daemon"))
    expect(relaydRuns.slice(relaydRuns.indexOf(`launchctl bootout ${RELAYD_JOB}`) + 1)).toEqual([
      ...Array.from({ length: 4 }, () => `launchctl print ${RELAYD_JOB}`),
      expect.stringMatching(/^launchctl bootstrap gui\/501 .*ai\.omo\.relay-daemon\.plist$/),
    ])
  })

  test("a device service job still running its old process after the wait fails the restart", async () => {
    const { host, runs } = fakeLaunchd({ lingerPrints: Number.POSITIVE_INFINITY })
    expect(await installColdWake(host, LAUNCH)).toMatchObject({ kind: "failed", step: "service_restart" })
    expect(relaydBootstraps(runs)).toEqual([])
  })

  test("uninstall with no LaunchAgent installed asks for no host and drains none", async () => {
    const { host, runs, omo } = fakeLaunchd()
    await uninstallColdWake(host, LAUNCH)
    expect(omo.state.running).toBe(true)
    expect(runs.filter((r) => r.startsWith("/usr/bin/env"))).toEqual([])
  })

  test("a drain that fails keeps the LaunchAgent plist, so the next uninstall tries again", async () => {
    const { host, home, omo } = fakeLaunchd()
    await installColdWake(host, LAUNCH)
    const failing: ColdWakeHost = {
      ...host,
      run: async (argv) =>
        argv.includes("stop") && argv[0] === "/usr/bin/env" ? { exitCode: 1, output: "busy\n" } : host.run(argv),
    }
    expect(await uninstallColdWake(failing, LAUNCH)).toEqual({ kind: "failed", step: "host_stop", detail: "busy" })
    expect(existsSync(LABEL_PLIST(home, "ai.omo.session-host"))).toBe(true)
    expect(await uninstallColdWake(host, LAUNCH)).toEqual({ kind: "removed", serviceRestarted: true })
    expect([existsSync(LABEL_PLIST(home, "ai.omo.session-host")), omo.state.running]).toEqual([false, false])
  })

  test("uninstall unloads and removes the LaunchAgent, drains its pinned host and removes the entry", async () => {
    const { host, home, state, runs, omo } = fakeLaunchd()
    await installColdWake(host, LAUNCH)
    runs.length = 0
    expect(await uninstallColdWake(host, LAUNCH)).toEqual({ kind: "removed", serviceRestarted: true })
    expect(existsSync(LABEL_PLIST(home, "ai.omo.session-host"))).toBe(false)
    expect(state.table).toBeUndefined()
    expect(omo.state.running).toBe(false)
    expect(runs.slice(0, 2)).toEqual(["launchctl bootout gui/501/ai.omo.session-host", `${OMO} status --json`])
    expect(runs[2]).toBe(`${OMO} stop --drain`)
    runs.length = 0
    expect(await uninstallColdWake(host, LAUNCH)).toEqual({ kind: "removed", serviceRestarted: false })
    expect(actions(runs).filter((r) => !r.includes("-extract"))).toEqual([])
  })
})
