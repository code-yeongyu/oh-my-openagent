import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import type { ColdWakeHost } from "../../src/cold-wake/index.ts"
import { SessionHostLaunch } from "../../src/cold-wake/session-host-unit.ts"
import type { RunCommand } from "../../src/run-command.ts"
import { type DeviceServiceUnitNames, deviceServiceUnitNames } from "../../src/instance-names.ts"

// omo#16914: one user's service manager holding two device service instances side by side. Unlike cold-wake-fakes.ts,
// these fakes key every unit, job and table by its name, so a call that reaches the wrong instance changes (or reads)
// that instance's state instead of a shared one.

const homes: string[] = []
export const removeInstanceHomes = (): void => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
}

const ok = (output = "") => ({ exitCode: 0, output })
const NOT_RUNNING = { exitCode: 3, output: "" }

export type Instance = {
  readonly stateDir: string
  readonly api: string
  readonly units: DeviceServiceUnitNames
  readonly launch: SessionHostLaunch
  readonly host: ColdWakeHost
}

/** Every file under `dir`, with its bytes: what an instance must find unchanged after the other one's lifecycle. */
export function snapshot(dir: string): Readonly<Record<string, string>> {
  const files: Record<string, string> = {}
  const walk = (at: string) => {
    if (!existsSync(at)) return
    for (const name of readdirSync(at)) {
      const path = join(at, name)
      if (statSync(path).isDirectory()) walk(path)
      else files[path] = readFileSync(path, "utf8")
    }
  }
  walk(dir)
  return files
}

/** Each argv the fake saw after `from` that names one of `units`' service manager names. */
export const callsNaming = (runs: readonly string[], from: number, units: DeviceServiceUnitNames): string[] => {
  const { instanceId: _, ...names } = units
  const own = new Set(Object.values(names).flatMap((name) => [name, `${name}.plist`]))
  return runs.slice(from).filter((run) => run.split(" ").some((arg) => own.has(arg) || own.has(basename(arg))))
}

function instanceOn(
  home: string,
  platform: "linux" | "darwin",
  run: RunCommand,
  stateDir: string,
  api: string,
  runtime: string,
): Instance {
  const units = deviceServiceUnitNames(stateDir, { platform, env: {}, home })
  const isDefault = units.instanceId === undefined
  const omoBin = join(home, ".omo", "binary-runtime", runtime, "omo")
  const launch = SessionHostLaunch.from({
    omoBin,
    execPath: omoBin,
    agentDir: isDefault ? join(home, ".omo", "agent") : join(stateDir, "..", "agent"),
    ...(isDefault ? {} : { stateDir, serviceApiUrl: api }),
  })
  const uid = platform === "darwin" ? 501 : 1000
  return { stateDir, api, units, launch, host: { platform, home, uid, run, pause: async () => {}, units } }
}

const B_STATE_DIR = "/srv/omo-instances/b/device-service"

/** systemctl --user over unit files and drop-ins under one home; each device service unit carries its own API. */
export function sharedSystemd() {
  const home = mkdtempSync(join(tmpdir(), "dsi-linux-"))
  homes.push(home)
  const unitDir = join(home, ".config", "systemd", "user")
  const states = new Map<string, { enabled: boolean; active: boolean }>()
  const runs: string[] = []
  const environment = (unit: string): string => {
    const dropIns = join(unitDir, `${unit}.d`)
    const texts = [
      join(unitDir, unit),
      ...(existsSync(dropIns) ? readdirSync(dropIns).map((f) => join(dropIns, f)) : []),
    ]
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path, "utf8"))
    return texts.flatMap((text) => [...text.matchAll(/^Environment=(".*")$/gm)].map((match) => match[1])).join(" ")
  }
  const run: RunCommand = async (argv) => {
    runs.push(argv.join(" "))
    if (argv[0] === "/usr/bin/env") return NOT_RUNNING
    const [verb = "", unit = ""] = argv.slice(2).filter((arg) => arg !== "--no-block" && arg !== "--now")
    if (verb === "daemon-reload") return ok()
    const state = states.get(unit) ?? { enabled: false, active: false }
    if (verb === "show") {
      if (argv.includes("Environment")) return ok(`${environment(unit)}\n`)
      const load = existsSync(join(unitDir, unit)) ? "loaded" : "not-found"
      if (argv.includes("--value")) return ok(`${load}\n`)
      const active = state.active ? "active" : "inactive"
      return ok(`LoadState=${load}\nUnitFileState=${state.enabled ? "enabled" : "disabled"}\nActiveState=${active}\n`)
    }
    if (verb === "enable") state.enabled = true
    if (verb === "start" || verb === "restart") state.active = true
    if (verb === "disable") Object.assign(state, { enabled: false, active: false })
    states.set(unit, state)
    return ok()
  }
  const install = (stateDir: string, api: string, runtime: string): Instance => {
    const instance = instanceOn(home, "linux", run, stateDir, api, runtime)
    mkdirSync(unitDir, { recursive: true })
    writeFileSync(
      join(unitDir, instance.units.relaydSystemdUnit),
      `[Service]\nExecStart=${stateDir}/bin/relayd\nEnvironment="OMO_SERVICE_API_URL=${api}"\n`,
    )
    states.set(instance.units.relaydSystemdUnit, { enabled: true, active: true })
    return instance
  }
  const a = install(join(home, ".omo", "device-service"), "https://a.example/", "5.1.1")
  const b = install(B_STATE_DIR, "https://b.example/", "5.1.1")
  return { home, unitDir, runs, states, a, b }
}

/** launchctl and plutil over plists under one home: each job and each table is its own label's. */
export function sharedLaunchd() {
  const home = mkdtempSync(join(tmpdir(), "dsi-darwin-"))
  homes.push(home)
  const agents = join(home, "Library", "LaunchAgents")
  const tables = new Map<string, string>()
  const loaded = new Set<string>()
  const runs: string[] = []
  const run: RunCommand = async (argv) => {
    runs.push(argv.join(" "))
    if (argv[0] === "/usr/bin/env") return NOT_RUNNING
    const [tool, verb, target = ""] = argv
    if (tool === "plutil") {
      const plist = argv.at(-1) ?? ""
      if (verb === "-extract" && target === "EnvironmentVariables") return ok()
      if (verb === "-extract") return tables.has(plist) ? ok(`${tables.get(plist)}\n`) : { exitCode: 1, output: "" }
      if (verb === "-replace") tables.set(plist, argv[4] ?? "")
      if (verb === "-remove") tables.delete(plist)
      return ok()
    }
    const label = target.split("/").at(2) ?? ""
    if (verb === "print")
      return loaded.has(label) ? ok("\tstate = running\n\tpid = 1\n") : { exitCode: 113, output: "" }
    if (verb === "bootout") loaded.delete(label)
    if (verb === "bootstrap") {
      const job = basename(argv[3] ?? "", ".plist")
      if (loaded.has(job)) return { exitCode: 5, output: "Bootstrap failed: 5: Input/output error" }
      loaded.add(job)
    }
    return ok()
  }
  const install = (stateDir: string, api: string, runtime: string): Instance => {
    const instance = instanceOn(home, "darwin", run, stateDir, api, runtime)
    mkdirSync(agents, { recursive: true })
    writeFileSync(join(agents, `${instance.units.relaydLaunchdLabel}.plist`), `<plist>${api}</plist>`)
    loaded.add(instance.units.relaydLaunchdLabel)
    return instance
  }
  const a = install(join(home, ".omo", "device-service"), "https://a.example/", "5.1.1")
  const b = install(B_STATE_DIR, "https://b.example/", "5.1.1")
  return { home, agents, runs, tables, loaded, a, b }
}
