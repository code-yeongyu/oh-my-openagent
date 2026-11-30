import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  launchdSessionHostPlist,
  SESSION_HOST_LAUNCHD_LABEL,
  SESSION_HOST_SYSTEMD_UNIT,
  SessionHostLaunch,
  systemdSessionHostUnit,
} from "../../device-service-core/src/cold-wake/session-host-unit.ts"
import { withPinnedColdStart } from "../bin/lib/pinned-session-host.js"

// omo#15401: on a machine whose operator host is the always-on session host unit (`omo daemon run --pinned`), every
// other start of that host (`omo host ensure`, a plain `omo daemon run`, the thread tools' ensure) must start it pinned
// too. A transient one idle-exits after 15 minutes and nothing starts it again, so remote creates to the machine fail.

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "omo-pinned-host-")))
  roots.push(root)
  return root
}

function installUnit(home: string, agentDir: string, platform: "linux" | "darwin"): void {
  const launch = SessionHostLaunch.from({ omoBin: "/opt/omo-launcher/omo", execPath: process.execPath, agentDir })
  const [path, text] =
    platform === "linux"
      ? [join(home, ".config", "systemd", "user", SESSION_HOST_SYSTEMD_UNIT), systemdSessionHostUnit(launch)]
      : [join(home, "Library", "LaunchAgents", `${SESSION_HOST_LAUNCHD_LABEL}.plist`), launchdSessionHostPlist(launch)]
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

for (const platform of ["linux", "darwin"] as const) {
  test(`#given the ${platform} session host unit for this agent dir #when an operator host start's env is built #then it asks for the persistent cold start`, () => {
    const home = scratch()
    // Characters each unit format escapes: the unit is matched as its renderer writes it, not as a raw substring.
    const agentDir = join(home, `agent 100% "$x" & <y>`)
    installUnit(home, agentDir, platform)
    expect(withPinnedColdStart({ HOME: home }, agentDir, platform).SENPI_RPC_HOST_COLD_START).toBe("persistent")
  })

  test(`#given a ${platform} session host unit for another agent dir #when an operator host start's env is built #then it is left transient`, () => {
    const home = scratch()
    installUnit(home, join(home, "other-agent"), platform)
    const env = { HOME: home }
    expect(withPinnedColdStart(env, join(home, "agent"), platform)).toEqual(env)
  })
}

test("#given no session host unit #when an operator host start's env is built #then it is unchanged", () => {
  const home = scratch()
  for (const platform of ["linux", "darwin", "win32"] as const)
    expect(withPinnedColdStart({ HOME: home }, join(home, "agent"), platform)).toEqual({ HOME: home })
})

test("#given the unit and a cold start the caller set itself #when an operator host start's env is built #then the caller's choice stands", () => {
  const home = scratch()
  const agentDir = join(home, "agent")
  installUnit(home, agentDir, "linux")
  const env = { HOME: home, SENPI_RPC_HOST_COLD_START: "transient" }
  expect(withPinnedColdStart(env, agentDir, "linux")).toEqual(env)
})

test.skipIf(process.platform === "win32")(
  "#given the session host unit for the agent dir #when omo host ensure or a plain omo daemon run starts the operator host #then the engine runs it pinned, and without the unit it does not",
  () => {
    const root = scratch()
    const home = join(root, "home")
    const agentDir = join(home, "agent")
    const engine = join(root, "node_modules", "@code-yeongyu", "senpi")
    const capture = join(root, "calls")
    mkdirSync(join(engine, "dist/bundle"), { recursive: true })
    mkdirSync(join(root, "plugin"))
    mkdirSync(home)
    cpSync(join(import.meta.dir, "../bin"), join(root, "bin"), { recursive: true })
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "omo-ai", type: "module", version: "1.0.0" }))
    writeFileSync(join(root, "plugin", "daemon-launch-spec.json"), "{}")
    writeFileSync(
      join(engine, "package.json"),
      JSON.stringify({
        name: "@code-yeongyu/senpi",
        type: "module",
        exports: { ".": "./dist/index.js", "./runtime-manifest.json": "./dist/bundle/runtime-manifest.json" },
      }),
    )
    writeFileSync(join(engine, ".omo-engine-prepared"), "1.0.0\n")
    writeFileSync(join(engine, "dist/index.js"), "")
    writeFileSync(join(engine, "dist/bundle/runtime-manifest.json"), "{}\n")
    writeFileSync(
      join(engine, "dist/bundle/cli.js"),
      `
      import { appendFileSync } from "node:fs"
      const args = process.argv.slice(2)
      appendFileSync(process.env.CAPTURE, JSON.stringify({ args, cold: process.env.SENPI_RPC_HOST_COLD_START ?? null }) + "\\n")
      console.log(JSON.stringify(args[1] === "status" ? { reachable: false } : { action: "start" }))
    `,
    )
    const coldStarts = (): (string | null)[] =>
      [
        ["host", "ensure"],
        ["daemon", "run"],
      ].map((args) => {
        writeFileSync(capture, "")
        const result = spawnSync(process.execPath, [join(root, "bin/omo.js"), ...args], {
          cwd: home,
          encoding: "utf8",
          env: { PATH: process.env.PATH, HOME: home, OMO_CODING_AGENT_DIR: agentDir, CAPTURE: capture },
        })
        expect(result.status, result.stderr).toBe(0)
        const calls: { args: string[]; cold: string | null }[] = readFileSync(capture, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
        const start = calls.find((call) => call.args[0] === "host" && call.args[1] === "ensure")
        expect(start, args.join(" ")).toBeDefined()
        return start?.cold ?? null
      })
    expect(coldStarts()).toEqual([null, null])
    installUnit(home, agentDir, process.platform === "darwin" ? "darwin" : "linux")
    expect(coldStarts()).toEqual(["persistent", "persistent"])
  },
)
