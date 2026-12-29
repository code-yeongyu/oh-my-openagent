import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import type { ColdWakeHost } from "../../src/cold-wake/index.ts"
import { SessionHostLaunch } from "../../src/cold-wake/session-host-unit.ts"
import type { RunCommand } from "../../src/run-command.ts"
import { deviceServiceUnitNames } from "../../src/instance-names.ts"

// The fakes the cold-wake suites share: they keep the state systemd, launchd and plutil would keep, over a temp home.

const tempHomes: string[] = []

/** Removes every temp home a fake created; each suite runs it after each test. */
export function removeTempHomes(): void {
  for (const dir of tempHomes.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/** The default device service instance's names: today's fixed ones (omo#16914). */
export const DEFAULT_UNITS = deviceServiceUnitNames("/h/.omo/device-service", {
  platform: "linux",
  env: {},
  home: "/h",
})

export const LAUNCH = SessionHostLaunch.from({ omoBin: "/opt/omo", execPath: "/opt/omo", agentDir: "/h/.omo/agent" })
export const UNIT_DIR = (home: string) => join(home, ".config", "systemd", "user")
export const DROP_IN = (home: string) => join(UNIT_DIR(home), "omo-relay-daemon.service.d", "50-omo-cold-wake.conf")

const ok = (output = "") => ({ exitCode: 0, output })

export const OMO = "/usr/bin/env OMO_CODING_AGENT_DIR=/h/.omo/agent /opt/omo daemon"

/** `omo daemon status/stop` for the agent dir: one operator host, launched with or without the cold-start pin. */
function fakeOmoHost(pinned: boolean) {
  const state = { running: true, pinned }
  const answer = (argv: readonly string[]) => {
    if (argv.includes("status")) {
      const envKeys = ["HOME", "OMO_AGENT_DIR", ...(state.pinned ? ["SENPI_RPC_HOST_COLD_START"] : [])]
      const endpoint = { socket: "/h/.omo/agent/rpc/rpc.sock", reachable: state.running, pid: 7, env_keys: envKeys }
      return ok(JSON.stringify({ endpoints: state.running ? [endpoint] : [] }))
    }
    if (argv.includes("stop")) state.running = false
    return ok(JSON.stringify({ action: "drained" }))
  }
  return { state, answer }
}

/** systemctl --user over the files under `home`: the effective Environment is the drop-in's, quoted the way systemd shows it. */
export function fakeSystemd(
  options: { readonly relayd?: boolean; readonly ownerTable?: string; readonly pinned?: boolean } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "cwl-"))
  tempHomes.push(home)
  const runs: string[] = []
  const unit = { enabled: false, active: false }
  const omo = fakeOmoHost(options.pinned ?? true)
  const run: RunCommand = async (argv) => {
    runs.push(argv.join(" "))
    if (argv[0] === "/usr/bin/env") return omo.answer(argv)
    const verb = argv[2]
    if (argv.includes("UnitFileState"))
      return ok(
        `UnitFileState=${unit.enabled ? "enabled" : "disabled"}\nActiveState=${unit.active ? "active" : "inactive"}\n`,
      )
    if (argv.at(-1) === "omo-session-host.service") {
      if (verb === "enable") unit.enabled = true
      if (verb === "start" || verb === "restart") unit.active = true
      if (verb === "disable") Object.assign(unit, { enabled: false, active: false })
      return ok()
    }
    if (argv.includes("LoadState")) return ok(options.relayd === false ? "not-found\n" : "loaded\n")
    if (argv.includes("Environment")) {
      const dropIn = existsSync(DROP_IN(home)) ? readFileSync(DROP_IN(home), "utf8") : ""
      const quoted = /^Environment=(".*")$/m.exec(dropIn)?.[1]
      const owner =
        options.ownerTable === undefined ? [] : [JSON.stringify(`OMO_RELAYD_SERVICES=${options.ownerTable}`)]
      return ok(`${["LANG=C", ...owner, ...(quoted === undefined ? [] : [quoted])].join(" ")}\n`)
    }
    return ok()
  }
  const host: ColdWakeHost = { platform: "linux", home, uid: 1000, run, pause: async () => {}, units: DEFAULT_UNITS }
  return { host, home, runs, unit, omo }
}

export const actions = (runs: readonly string[]) =>
  runs.filter((r) => !r.includes(" show ") && !r.endsWith(" status --json"))

export const LABEL_PLIST = (home: string, label: string) => join(home, "Library", "LaunchAgents", `${label}.plist`)

export const RELAYD_JOB = "gui/501/ai.omo.relay-daemon"

/**
 * omo#14069: OmO Desktop reinstalls the device service once, from a plist that kept or dropped the table. `rewrites`:
 * the kept table comes back re-serialized, with another service's entry first and its own whitespace, the way a writer
 * that parses and re-emits it would leave it.
 */
export type Interloper = {
  readonly at: "bootout" | "bootstrap" | "settle"
  readonly keepsTable: boolean
  readonly rewrites?: boolean
}

const SIBLING_SERVICE = { other: { launchd: "com.example.other", senders: [] } }

/**
 * launchctl and plutil over one in-memory table value; the relayd plist file only has to exist, and its job starts
 * loaded (pid 100). As launchd does, a bootstrap of a loaded job fails with "5: Input/output error". `lingerPrints`: a
 * booted-out job still prints as loaded, with its old pid, that many times. `interloper`: another writer loads the
 * device service job once, right after omo's bootout of it, right before omo's bootstrap of it, or after omo's
 * bootstrap succeeded ("settle", at the next read of the table).
 */
export function fakeLaunchd(
  options: {
    readonly bootstrapFailures?: number
    readonly lingerPrints?: number
    readonly interloper?: Interloper
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "cwd-"))
  tempHomes.push(home)
  const relayd = LABEL_PLIST(home, "ai.omo.relay-daemon")
  mkdirSync(dirname(relayd), { recursive: true })
  writeFileSync(relayd, "<plist/>")
  const state: {
    table: string | undefined
    jobs: Map<string, string>
    failures: number
    lingering: { job: string; pid: string; prints: number } | undefined
    nextPid: number
  } = {
    table: undefined,
    jobs: new Map([[RELAYD_JOB, "100"]]),
    failures: options.bootstrapFailures ?? 0,
    lingering: undefined,
    nextPid: 200,
  }
  let interloper = options.interloper
  let relaydBootstrapped = false
  const interlope = (at: Interloper["at"]) => {
    if (interloper?.at !== at || (at !== "settle" && state.jobs.has(RELAYD_JOB))) return
    if (!interloper.keepsTable) state.table = undefined
    else if (interloper.rewrites)
      state.table = JSON.stringify({ ...SIBLING_SERVICE, ...(state.table ? JSON.parse(state.table) : {}) }, null, 2)
    state.jobs.set(RELAYD_JOB, "900")
    state.lingering = undefined
    interloper = undefined
  }
  const runs: string[] = []
  const omo = fakeOmoHost(true)
  const run: RunCommand = async (argv) => {
    runs.push(argv.join(" "))
    if (argv[0] === "/usr/bin/env") return omo.answer(argv)
    const [tool, verb, target = "", value] = argv
    if (tool === "plutil" && verb === "-extract" && target !== "EnvironmentVariables" && relaydBootstrapped)
      interlope("settle")
    if (tool === "plutil" && verb === "-extract")
      return target === "EnvironmentVariables" || state.table !== undefined
        ? ok(`${state.table ?? ""}\n`)
        : { exitCode: 1, output: "No value at that key path" }
    if (tool === "plutil" && verb === "-replace") state.table = argv[4]
    if (tool === "plutil" && verb === "-remove") state.table = undefined
    if (tool !== "launchctl") return ok()
    const lingering = state.lingering?.job === target && state.lingering.prints > 0 ? state.lingering : undefined
    if (verb === "print") {
      const pid = state.jobs.get(target)
      if (pid !== undefined) return ok(`\tstate = running\n\tpid = ${pid}\n`)
      if (lingering === undefined) return { exitCode: 113, output: "not found" }
      lingering.prints--
      return ok(`\tstate = running\n\tpid = ${lingering.pid}\n`)
    }
    if (verb === "bootout") {
      const pid = state.jobs.get(target)
      state.jobs.delete(target)
      if (pid !== undefined) state.lingering = { job: target, pid, prints: options.lingerPrints ?? 0 }
      if (target === RELAYD_JOB) interlope("bootout")
    }
    if (verb === "bootstrap") {
      const job = `${target}/${value?.endsWith("ai.omo.session-host.plist") ? "ai.omo.session-host" : "ai.omo.relay-daemon"}`
      if (job === RELAYD_JOB) interlope("bootstrap")
      const stillLeaving = state.lingering?.job === job && state.lingering.prints > 0
      if (stillLeaving || state.jobs.has(job) || state.failures-- > 0)
        return { exitCode: 5, output: "Bootstrap failed: 5: Input/output error" }
      state.jobs.set(job, String(state.nextPid++))
      if (job === RELAYD_JOB) relaydBootstrapped = true
    }
    return ok()
  }
  const host: ColdWakeHost = { platform: "darwin", home, uid: 501, run, pause: async () => {}, units: DEFAULT_UNITS }
  /** Arms another writer for the next restart, after the fake was created (an uninstall after an install). */
  const arm = (next: Interloper) => {
    interloper = next
    relaydBootstrapped = false
  }
  return { host, home, runs, state, relayd, omo, arm }
}
