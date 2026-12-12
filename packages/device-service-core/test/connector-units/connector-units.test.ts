import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ColdWakeHost } from "../../src/cold-wake/index.ts"
import { connectorLaunch, connectorLaunchdPlist, connectorSystemdUnitText } from "../../src/connector-units/launch.ts"
import { parseConnectorRecord } from "../../src/connector-units/record.ts"
import { registerConnectors, removeConnector } from "../../src/connector-units/register.ts"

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

function world(platform: "linux" | "darwin", refuse: (argv: readonly string[]) => boolean = () => false) {
  const home = temp("cu-home-")
  const records = join(home, "records")
  const bundles = join(home, "bundles")
  mkdirSync(records, { recursive: true })
  mkdirSync(bundles, { recursive: true })
  const runs: string[] = []
  const host: ColdWakeHost = {
    platform,
    home,
    uid: 501,
    run: async (argv) => {
      runs.push(argv.join(" "))
      return refuse(argv) ? { exitCode: 1, output: "Failed to start\nmore" } : { exitCode: 0, output: "" }
    },
    pause: async () => {},
  }
  const add = (id: string, extra: Record<string, unknown> = {}) => {
    const bundle = join(bundles, `${id}.js`)
    writeFileSync(bundle, "// bundle")
    writeFileSync(join(records, `${id}.json`), JSON.stringify({ v: 1, id, key: KEY, bundle, ...extra }))
    return bundle
  }
  return { home, records, host, runs, add }
}

const ENV = { HOME: "/h", PATH: "/usr/bin", SECRET_TOKEN: "leak", BUN_CONFIG_PRELOAD: "x", LANG: "C" }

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
  const w = world("linux", (argv) => argv.includes("omo-connector-two.service") && argv.includes("restart"))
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

test("macOS: a LaunchAgent per connector, bootstrapped into the user's GUI domain; an unchanged running one is left", async () => {
  const w = world("darwin", (argv) => argv[1] === "print")
  w.add("one")
  await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
  const plist = join(w.home, "Library/LaunchAgents/ai.omo.connector.one.plist")
  expect(readFileSync(plist, "utf8")).toContain("<string>ai.omo.connector.one</string>")
  expect(w.runs).toContain(`launchctl bootstrap gui/501 ${plist}`)
  const again = world("darwin")
  again.add("one")
  await registerConnectors(again.host, again.records, { bun: "/opt/bun", env: ENV })
  again.runs.length = 0
  await registerConnectors(again.host, again.records, { bun: "/opt/bun", env: ENV })
  expect(again.runs).toEqual(["launchctl print gui/501/ai.omo.connector.one"])
})

test("removing a connector stops its unit and deletes it", async () => {
  const w = world("linux")
  w.add("one")
  await registerConnectors(w.host, w.records, { bun: "/opt/bun", env: ENV })
  expect(await removeConnector(w.host, "one")).toBe(true)
  expect(existsSync(join(w.home, ".config/systemd/user/omo-connector-one.service"))).toBe(false)
  expect(w.runs).toContain("systemctl --user disable --now omo-connector-one.service")
  expect(await removeConnector(w.host, "one")).toBe(false)
})

test("Linux: linger is asked for only when the owner allows it, and a refusal is every connector's state", async () => {
  const off = world("linux")
  off.add("one")
  await registerConnectors(off.host, off.records, { bun: "/opt/bun", env: ENV })
  expect(off.runs).not.toContain("loginctl enable-linger")
  const refused = world("linux", (argv) => argv[0] === "loginctl")
  refused.add("one")
  const outcome = await registerConnectors(refused.host, refused.records, { bun: "/opt/bun", env: ENV, linger: true })
  expect(outcome.connectors).toEqual([{ id: "one", state: "failed", step: "linger", detail: "Failed to start" }])
})
