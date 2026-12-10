import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { LEGACY_PRIMARY_HOST_LABEL, retireLegacyPrimaryHost } from "../../src/cold-wake/index.ts"
import { fakeLaunchd, fakeSystemd, LABEL_PLIST, removeTempHomes } from "./cold-wake-fakes.ts"

// omo#13114: an older omo installed a KeepAlive LaunchAgent `ai.omo.primary-host` that loops `omo host ensure` and keeps
// respawning helpers. A current omo unloads and removes exactly that agent, on macOS only, and running it again changes
// nothing. The launchctl seam is the fake's: it keeps the loaded jobs launchd would keep.

afterEach(removeTempHomes)

const JOB = `gui/501/${LEGACY_PRIMARY_HOST_LABEL}`

const withLegacyAgent = (options: { readonly loaded: boolean; readonly plist: boolean }) => {
  const fake = fakeLaunchd()
  const plist = LABEL_PLIST(fake.home, LEGACY_PRIMARY_HOST_LABEL)
  if (options.plist) {
    mkdirSync(dirname(plist), { recursive: true })
    writeFileSync(plist, "<plist><!-- while true; do omo host ensure --json; sleep 60; done --></plist>")
  }
  if (options.loaded) fake.state.jobs.set(JOB, "300")
  // Neighbours that must never be touched.
  const sessionHost = LABEL_PLIST(fake.home, "ai.omo.session-host")
  writeFileSync(sessionHost, "<plist/>")
  fake.state.jobs.set("gui/501/ai.omo.session-host", "301")
  fake.state.jobs.set("gui/501/ai.omo.relay-daemon", "302")
  return { ...fake, plist, sessionHost }
}

describe("retiring the legacy ai.omo.primary-host agent", () => {
  test("a loaded agent with its plist is booted out and its plist removed", async () => {
    const { host, runs, state, plist } = withLegacyAgent({ loaded: true, plist: true })
    expect(await retireLegacyPrimaryHost(host)).toEqual({ kind: "retired" })
    expect(runs).toEqual([`launchctl print ${JOB}`, `launchctl bootout ${JOB}`])
    expect(state.jobs.has(JOB)).toBe(false)
    expect(existsSync(plist)).toBe(false)
  })

  test("is idempotent: a second run finds nothing and changes nothing", async () => {
    const { host, runs } = withLegacyAgent({ loaded: true, plist: true })
    await retireLegacyPrimaryHost(host)
    runs.length = 0
    expect(await retireLegacyPrimaryHost(host)).toEqual({ kind: "absent" })
    expect(runs).toEqual([`launchctl print ${JOB}`])
  })

  test("a loaded agent whose plist is already gone is still booted out", async () => {
    const { host, runs, state } = withLegacyAgent({ loaded: true, plist: false })
    expect(await retireLegacyPrimaryHost(host)).toEqual({ kind: "retired" })
    expect(runs).toContain(`launchctl bootout ${JOB}`)
    expect(state.jobs.has(JOB)).toBe(false)
  })

  test("an unloaded agent's leftover plist is removed without a bootout, so it never loads at the next login", async () => {
    const { host, runs, plist } = withLegacyAgent({ loaded: false, plist: true })
    expect(await retireLegacyPrimaryHost(host)).toEqual({ kind: "retired" })
    expect(runs).toEqual([`launchctl print ${JOB}`])
    expect(existsSync(plist)).toBe(false)
  })

  test("no other agent is touched", async () => {
    const { host, runs, state, sessionHost, relayd } = withLegacyAgent({ loaded: true, plist: true })
    await retireLegacyPrimaryHost(host)
    expect(runs.every((run) => run.endsWith(` ${JOB}`))).toBe(true)
    expect(state.jobs.get("gui/501/ai.omo.session-host")).toBe("301")
    expect(state.jobs.get("gui/501/ai.omo.relay-daemon")).toBe("302")
    expect(readFileSync(sessionHost, "utf8")).toBe("<plist/>")
    expect(existsSync(relayd)).toBe(true)
  })

  test("a bootout that leaves the agent loaded is a failure, and the plist stays for the next run", async () => {
    const fake = withLegacyAgent({ loaded: true, plist: true })
    const host = {
      ...fake.host,
      run: async (argv: readonly string[]) =>
        argv[1] === "bootout" ? { exitCode: 5, output: "Boot-out failed: 5: Input/output error" } : fake.host.run(argv),
    }
    expect(await retireLegacyPrimaryHost(host)).toEqual({
      kind: "failed",
      step: "legacy_bootout",
      detail: "Boot-out failed: 5: Input/output error",
    })
    expect(existsSync(fake.plist)).toBe(true)
  })

  test("off macOS nothing runs", async () => {
    const { host, runs } = fakeSystemd()
    expect(await retireLegacyPrimaryHost(host)).toEqual({ kind: "unsupported" })
    expect(runs).toEqual([])
  })
})
