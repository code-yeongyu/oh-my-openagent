import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ColdWakeHost } from "../../src/cold-wake/index.ts"
import { connectorLaunch, connectorLaunchdPlist, connectorSystemdUnitText } from "../../src/connector-units/launch.ts"
import { parseConnectorRecord } from "../../src/connector-units/record.ts"
import { registerConnectors, removeConnector } from "../../src/connector-units/register.ts"
import { observeStartup, type Probe } from "../../src/connector-units/startup.ts"

const KEY = `${"A".repeat(42)}Q`
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

type Behaviour = {
  /** The connector's process exits as soon as it starts (an unreadable bundle, a crash at load). */
  readonly exits?: ReadonlySet<string>
  /** The manager refuses this command (exit 1). */
  readonly refuse?: (argv: readonly string[]) => boolean
  /** The command cannot be run at all (the host's run rejects). */
  readonly reject?: (argv: readonly string[]) => boolean
  /** Stopping this connector fails and its process keeps running. */
  readonly stopFails?: Set<string>
  /** The manager cannot be asked about this connector (a bus that will not connect, an operation not permitted). */
  readonly queryFails?: ReadonlySet<string>
}

/** A user service manager kept in memory: which connectors run, under which pid, and how the last one exited. */
function world(platform: "linux" | "darwin", behaviour: Behaviour = {}) {
  const home = temp("cu-home-")
  const records = join(home, "records")
  const bundles = join(home, "bundles")
  mkdirSync(records, { recursive: true })
  mkdirSync(bundles, { recursive: true })
  const runs: string[] = []
  const up = new Map<string, number>()
  const exited = new Set<string>()
  let pids = 100
  const idOf = (argv: readonly string[]) =>
    argv
      .map((arg) => /(?:omo-connector-|ai\.omo\.connector\.)([a-z0-9._-]+?)(?:\.service|\.plist)?$/.exec(arg)?.[1])
      .find((id) => id !== undefined) ?? ""
  const start = (id: string) => {
    if (behaviour.exits?.has(id)) {
      up.delete(id)
      exited.add(id)
    } else up.set(id, pids++)
  }
  const stop = (id: string) => {
    if (behaviour.stopFails?.has(id)) return { exitCode: 1, output: "Failed to stop: Access denied" }
    up.delete(id)
    exited.delete(id)
    return { exitCode: 0, output: "" }
  }
  const answer = (argv: readonly string[]): { exitCode: number; output: string } => {
    const id = idOf(argv)
    const [tool, verb] = argv[0] === "systemctl" ? [argv[0], argv[2]] : [argv[0], argv[1]]
    if (tool === "systemctl" && (verb === "start" || verb === "restart")) start(id)
    if (tool === "systemctl" && verb === "disable") return stop(id)
    if (behaviour.queryFails?.has(id) && (verb === "is-active" || (tool === "launchctl" && verb === "print")))
      return { exitCode: 1, output: "Failed to connect to bus: Operation not permitted" }
    if (tool === "systemctl" && verb === "is-active")
      return up.has(id) ? { exitCode: 0, output: "active" } : { exitCode: 3, output: "inactive" }
    if (tool === "systemctl" && verb === "show")
      return up.has(id)
        ? {
            exitCode: 0,
            output: `ActiveState=active\nSubState=running\nMainPID=${up.get(id)}\nExecMainStatus=0\nResult=success`,
          }
        : {
            exitCode: 0,
            output: `ActiveState=${exited.has(id) ? "activating" : "inactive"}\nSubState=${exited.has(id) ? "auto-restart" : "dead"}\nMainPID=0\nExecMainStatus=1\nResult=exit-code`,
          }
    if (tool === "journalctl") return { exitCode: 0, output: "error: Cannot read bundle\nmore" }
    if (tool === "launchctl" && verb === "bootstrap") start(idOf([argv[3] ?? ""]))
    if (tool === "launchctl" && verb === "bootout")
      return up.has(id) || exited.has(id) ? stop(id) : { exitCode: 3, output: "No such process" }
    if (tool === "launchctl" && verb === "print") {
      if (up.has(id)) return { exitCode: 0, output: `\tstate = running\n\tpid = ${up.get(id)}\n` }
      if (exited.has(id)) return { exitCode: 0, output: "\tstate = not running\n\tlast exit code = 1\n" }
      return { exitCode: 113, output: "Could not find service" }
    }
    return { exitCode: 0, output: "" }
  }
  const host: ColdWakeHost = {
    platform,
    home,
    uid: 501,
    run: async (argv) => {
      runs.push(argv.join(" "))
      if (behaviour.reject?.(argv)) throw new Error("spawn systemctl ENOENT")
      if (behaviour.refuse?.(argv)) return { exitCode: 1, output: "Failed to start\nmore" }
      return answer(argv)
    },
    pause: async () => {},
  }
  const add = (id: string, extra: Record<string, unknown> = {}) => {
    const bundle = join(bundles, `${id}.js`)
    writeFileSync(bundle, "// bundle")
    writeFileSync(join(records, `${id}.json`), JSON.stringify({ v: 1, id, key: KEY, bundle, ...extra }))
    return bundle
  }
  return { home, records, host, runs, add, up }
}

const ENV = {
  HOME: "/h",
  PATH: "/usr/bin",
  SECRET_TOKEN: "leak",
  BUN_CONFIG_PRELOAD: "x",
  LANG: "C",
}

test("a connector runs from /, with bun's config, .env and auto-install off and only allowlisted variables", () => {
  const launch = connectorLaunch({ id: "slack-browser", key: KEY, bundle: "/b/c.js" }, { bun: "/opt/bun", env: ENV })
  expect(launch.argv).toEqual(["/opt/bun", "--config=/dev/null", "--no-env-file", "--no-install", "/b/c.js"])
  expect(launch.env.map(([key]) => key)).toEqual(["HOME", "PATH", "LANG", "DORI_CONNECTOR_ID"])
  const unit = connectorSystemdUnitText(launch)
  expect(unit).toContain("WorkingDirectory=/")
  expect(unit).toContain('ExecStart=/usr/bin/env -i "HOME=/h"')
  expect(unit).not.toContain("SECRET_TOKEN")
  expect(unit).toContain("Restart=on-failure")
  const plist = connectorLaunchdPlist(launch)
  expect(plist).toContain("<string>-i</string>")
  expect(plist).toContain("<key>WorkingDirectory</key>\n  <string>/</string>")
  expect(plist).not.toContain("SECRET_TOKEN")
})

test("guard (acceptance 5): ids and keys outside dori-link's grammar are refused", () => {
  const good = { v: 1, id: "slack-browser", key: KEY, bundle: "/b/c.js" }
  expect(parseConnectorRecord("slack-browser.json", JSON.stringify(good))).toEqual({
    id: "slack-browser",
    key: KEY,
    bundle: "/b/c.js",
  })
  const bad: [string, unknown][] = [
    ["Slack.json", { ...good, id: "Slack" }],
    ["-x.json", { ...good, id: "-x" }],
    ["slack-browser.json", { ...good, key: "short" }],
    ["slack-browser.json", { ...good, key: `${"A".repeat(42)}B` }],
    ["slack-browser.json", { ...good, bundle: "relative/c.js" }],
    ["slack-browser.json", { ...good, bundle: "/b/c\n.js" }],
    ["other.json", good],
    ["slack-browser.json", { ...good, v: 2 }],
    ["slack-browser.json", { ...good, extra: 1 }],
  ]
  for (const [file, value] of bad) expect(parseConnectorRecord(file, JSON.stringify(value))).toHaveProperty("reason")
})

test("Linux: each connector gets its own user unit, enabled and started", async () => {
  const w = world("linux")
  w.add("one")
  w.add("two")
  const outcome = await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
  expect(outcome.connectors).toEqual([
    { id: "one", state: "running" },
    { id: "two", state: "running" },
  ])
  expect(existsSync(join(w.home, ".config/systemd/user/omo-connector-one.service"))).toBe(true)
  expect(w.runs).toContain("systemctl --user enable omo-connector-two.service")
})

test("guard (acceptance 4): a stray or malformed file stops nothing", async () => {
  const w = world("linux")
  w.add("one")
  writeFileSync(join(w.records, "broken.json"), "{ not json")
  writeFileSync(join(w.records, "Bad.json"), JSON.stringify({ v: 1, id: "Bad", key: KEY, bundle: "/x" }))
  const outcome = await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
  expect(outcome.connectors).toEqual([{ id: "one", state: "running" }])
  expect(outcome.skipped.map((each) => each.file).toSorted()).toEqual(["Bad.json", "broken.json"])
})

test("guard (acceptance 2): a missing bundle or a refused start is that connector's state, never a throw", async () => {
  const w = world("linux", {
    refuse: (argv) => argv.includes("omo-connector-two.service") && argv.includes("restart"),
  })
  w.add("one")
  const missing = w.add("gone")
  rmSync(missing)
  w.add("two")
  const outcome = await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
  expect(outcome.connectors).toEqual([
    { id: "gone", state: "missing", detail: "bundle not found" },
    { id: "one", state: "running" },
    { id: "two", state: "failed", step: "restart", detail: "Failed to start" },
  ])
})

test("guard (acceptance 2): a started unit whose process exits is failed with its exit, not running", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    const w = world(platform, { exits: new Set(["bad"]) })
    w.add("bad")
    w.add("good")
    const outcome = await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
    expect(outcome.connectors).toEqual([
      {
        id: "bad",
        state: "failed",
        step: "start",
        detail:
          platform === "linux"
            ? "activating/auto-restart, exit status 1 (exit-code): error: Cannot read bundle"
            : "not running, last exit code 1",
      },
      { id: "good", state: "running" },
    ])
  }
})

test("guard (acceptance 2): an install step that throws or cannot run fails only its own connector", async () => {
  const fs = world("linux")
  fs.add("one")
  fs.add("two")
  mkdirSync(join(fs.home, ".config/systemd/user/omo-connector-one.service"), { recursive: true })
  const faulted = await registerConnectors(fs.host, fs.records, { bun: "/opt/bun", env: ENV })
  expect(faulted.connectors[0]).toMatchObject({ id: "one", state: "failed", step: "write" })
  expect(faulted.connectors[1]).toEqual({ id: "two", state: "running" })
  const rejected = world("darwin", {
    reject: (argv) => argv[1] === "bootstrap" && argv[3]?.includes("one") === true,
  })
  rejected.add("one")
  rejected.add("two")
  const outcome = await registerConnectors(rejected.host, rejected.records, {
    bun: "/opt/bun",
    env: ENV,
  })
  expect(outcome.connectors).toEqual([
    { id: "one", state: "failed", step: "bootstrap", detail: "spawn systemctl ENOENT" },
    { id: "two", state: "running" },
  ])
})

test("macOS: a LaunchAgent per connector, bootstrapped into the user's GUI domain; an unchanged running one is left", async () => {
  const w = world("darwin")
  w.add("one")
  await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
  const plist = join(w.home, "Library/LaunchAgents/ai.omo.connector.one.plist")
  expect(readFileSync(plist, "utf8")).toContain("<string>ai.omo.connector.one</string>")
  expect(w.runs).toContain(`launchctl bootstrap gui/501 ${plist}`)
  w.runs.length = 0
  expect((await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })).connectors).toEqual([
    { id: "one", state: "running" },
  ])
  expect(w.runs.every((run) => run === "launchctl print gui/501/ai.omo.connector.one")).toBe(true)
})

test("removing a connector stops it, deletes its unit and its record, and the next pass leaves it removed", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    const w = world(platform)
    w.add("one")
    await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
    expect(await removeConnector(w.host, w.records, "one")).toEqual({ state: "removed" })
    expect(w.up.has("one")).toBe(false)
    expect(existsSync(join(w.records, "one.json"))).toBe(false)
    expect((await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })).connectors).toEqual([])
    expect(await removeConnector(w.host, w.records, "one")).toEqual({ state: "absent" })
  }
})

test("guard: a stop that fails keeps the unit and the record, says so, and a retry stops it", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    const stopFails = new Set(["one"])
    const w = world(platform, { stopFails })
    w.add("one")
    await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
    const unit =
      platform === "linux"
        ? join(w.home, ".config/systemd/user/omo-connector-one.service")
        : join(w.home, "Library/LaunchAgents/ai.omo.connector.one.plist")
    expect(await removeConnector(w.host, w.records, "one")).toEqual({
      state: "failed",
      step: "stop",
      detail: "Failed to stop: Access denied",
    })
    expect(w.up.has("one")).toBe(true)
    expect(existsSync(unit)).toBe(true)
    expect(existsSync(join(w.records, "one.json"))).toBe(true)
    stopFails.clear()
    expect(await removeConnector(w.host, w.records, "one")).toEqual({ state: "removed" })
    expect(existsSync(unit)).toBe(false)
  }
})

test("Linux: linger is asked for only when the owner allows it, and a refusal is every connector's state", async () => {
  const off = world("linux")
  off.add("one")
  await registerConnectors(off.host, off.records, { bun: "/opt/bun", env: ENV })
  expect(off.runs).not.toContain("loginctl enable-linger")
  const refused = world("linux", { refuse: (argv) => argv[0] === "loginctl" })
  refused.add("one")
  const outcome = await registerConnectors(refused.host, refused.records, {
    bun: "/opt/bun",
    env: ENV,
    linger: true,
  })
  expect(outcome.connectors).toEqual([{ id: "one", state: "failed", step: "linger", detail: "Failed to start" }])
  const rejected = world("linux", { reject: (argv) => argv[0] === "loginctl" })
  rejected.add("one")
  const thrown = await registerConnectors(rejected.host, rejected.records, {
    bun: "/opt/bun",
    env: ENV,
    linger: true,
  })
  expect(thrown.connectors).toEqual([{ id: "one", state: "failed", step: "linger", detail: "spawn systemctl ENOENT" }])
})

test("guard: when neither the stop nor the manager's answer confirms the connector is down, nothing is deleted", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    const w = world(platform, { stopFails: new Set(["one"]), queryFails: new Set(["one"]) })
    w.add("one")
    await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
    const unit =
      platform === "linux"
        ? join(w.home, ".config/systemd/user/omo-connector-one.service")
        : join(w.home, "Library/LaunchAgents/ai.omo.connector.one.plist")
    expect(await removeConnector(w.host, w.records, "one")).toMatchObject({ state: "failed", step: "stop" })
    expect(w.up.has("one")).toBe(true)
    expect(existsSync(unit)).toBe(true)
    expect(existsSync(join(w.records, "one.json"))).toBe(true)
  }
})

test("guard: a process up at the first probe but gone, or another pid, at the second is failed at start", async () => {
  const w = world("linux")
  const up = (pid: string): Probe => ({ running: true, pid, detail: "active/running" })
  const gone: Probe = { running: false, pid: "0", detail: "activating/auto-restart" }
  for (const [first, second] of [
    [up("41"), gone],
    [up("41"), up("42")],
  ] as const) {
    const probes = [first, second]
    const outcome = await observeStartup(
      w.host,
      "flaky",
      async () => probes.shift() ?? gone,
      async () => "",
    ).catch((error: unknown) => error)
    expect(outcome).toMatchObject({ step: "start" })
    expect(probes).toEqual([])
  }
})

test("guard: an id that is not a connector id is refused before any file or command is touched", async () => {
  const w = world("linux")
  const outside = join(w.records, "..", "x.json")
  writeFileSync(outside, "{}")
  for (const id of ["../x", "a/b", "..", ""]) {
    expect(await removeConnector(w.host, w.records, id)).toEqual({
      state: "failed",
      step: "id",
      detail: "not a connector id",
    })
  }
  expect(existsSync(outside)).toBe(true)
  expect(w.runs).toEqual([])
})
