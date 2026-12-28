import { accessSync, constants } from "node:fs"
import { basename, delimiter, isAbsolute, join } from "node:path"

import { OMO_HOME_ENV } from "@oh-my-opencode/utils/home-directory"

import { DEVICE_SERVICE_STATE_DIR_ENV } from "../state-dir.ts"

/** The account service a device service instance and its session host serve. */
export const SERVICE_API_URL_ENV = "OMO_SERVICE_API_URL"

// omo#13594: the ONE session host unit of a device service instance, always on beside it and its only cold-wake unit: the
// device service starts it only by the name its launch-time table carries (OMO_RELAYD_SERVICES entry "omo"), which
// deviceServiceUnitNames derives from the instance's state dir (omo#16914), and it runs exactly `<omo> daemon run
// --pinned` for the agent dir the bootstrap registered, so neither the name nor the command is something a caller can
// configure. `--pinned`: the host it starts never idle-exits. A non-default instance's unit also names its state dir and
// account service, so the host it starts registers with that instance and no other.
//
// `omo daemon run` ensures the host, which detaches, and exits. The service manager runs it once per start: at login and
// on every cold wake (the device service starts the unit), so a host that died is ensured again then; one that runs is
// reused and never killed (systemd KillMode=process, launchd AbandonProcessGroup), so a stop never ends a session.
const ENSURE_TIMEOUT_SECONDS = 300

export class ColdWakeUnitError extends Error {}

const hasControlCharacter = (value: string): boolean =>
  [...value].some((char) => {
    const code = char.charCodeAt(0)
    return code < 0x20 || code === 0x7f
  })

// A control character (a newline above all) would end the quoted value and start a unit line of its own.
const checked = (name: string, value: string, absolute: boolean): string => {
  if (value === "" || hasControlCharacter(value)) throw new ColdWakeUnitError(`the ${name} has a control character`)
  if (absolute && !isAbsolute(value)) throw new ColdWakeUnitError(`the ${name} is not an absolute path`)
  return value
}

/** The checked start of the session host: the argv and environment both unit renderers write. */
export class SessionHostLaunch {
  private readonly checked = true
  /** The omo program: the binary, or the runtime and the launcher script. */
  private readonly program: readonly string[]
  readonly argv: readonly string[]
  readonly env: readonly (readonly [string, string])[]

  private constructor(program: readonly string[], env: readonly (readonly [string, string])[]) {
    this.program = program
    this.argv = [...program, "daemon", "run", "--pinned"]
    this.env = env
  }

  /** Another omo command for the same agent dir, run the way the unit runs it (through env, no shell). */
  omoCommand(args: readonly string[]): readonly string[] {
    return ["/usr/bin/env", ...this.env.map(([key, value]) => `${key}=${value}`), ...this.program, ...args]
  }

  /**
   * A compiled omo runs directly. An npm launcher script (`bin/omo.js`) needs a JS runtime: the current one when it is
   * bun or node, else (a compiled caller, omo#13781) the preferred runtime, then the other, from `findRuntime`, which
   * defaults to an executable lookup on the unit's `path`.
   */
  static from(options: {
    readonly omoBin: string
    readonly execPath: string
    readonly agentDir: string
    readonly path?: string | undefined
    /** A non-default device service instance's state dir and account service (omo#16914); the default's unit names neither. */
    readonly stateDir?: string | undefined
    readonly serviceApiUrl?: string | undefined
    /** The omo home, when it is not the default one: the host's sign-in and account files are that home's (#12978). */
    readonly omoHome?: string | undefined
    readonly preferredRuntime?: string | undefined
    readonly findRuntime?: (name: "bun" | "node") => string | null
  }): SessionHostLaunch {
    const program = checked("omo binary", options.omoBin, true)
    const findRuntime = options.findRuntime ?? ((name: "bun" | "node") => executableOnPath(name, options.path))
    const omo = program.endsWith(".js") ? [launcherRuntime({ ...options, findRuntime }), program] : [program]
    const env: (readonly [string, string])[] = [["OMO_CODING_AGENT_DIR", checked("agent dir", options.agentDir, true)]]
    if (options.path !== undefined && options.path !== "") env.push(["PATH", checked("PATH", options.path, false)])
    if (options.stateDir !== undefined)
      env.push([DEVICE_SERVICE_STATE_DIR_ENV, checked("device service state dir", options.stateDir, true)])
    if (options.serviceApiUrl !== undefined && options.serviceApiUrl !== "")
      env.push([SERVICE_API_URL_ENV, checked("account service URL", options.serviceApiUrl, false)])
    if (options.omoHome !== undefined) env.push([OMO_HOME_ENV, checked("omo home", options.omoHome, true)])
    return new SessionHostLaunch(omo, env)
  }
}

function executableOnPath(name: string, path: string | undefined): string | null {
  for (const directory of (path ?? "").split(delimiter)) {
    if (!directory) continue
    const candidate = join(directory, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      continue
    }
  }
  return null
}

function launcherRuntime(options: {
  readonly execPath: string
  readonly preferredRuntime?: string | undefined
  readonly findRuntime?: (name: "bun" | "node") => string | null
}): string {
  const current = checked("runtime", options.execPath, true)
  const name = basename(current)
  if (name === "bun" || name === "node") return current
  const first = options.preferredRuntime === "node" ? "node" : "bun"
  const runtime = options.findRuntime?.(first) ?? options.findRuntime?.(first === "bun" ? "node" : "bun")
  if (!runtime) throw new ColdWakeUnitError("Cannot start the omo JavaScript launcher: no bun or node runtime on PATH")
  return checked("runtime", runtime, true)
}

// systemd expands %-specifiers in ExecStart= and Environment=, and $VAR in ExecStart=, even inside quotes: double them.
export const systemdQuote = (value: string, dollars: boolean): string => {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")
  return `"${dollars ? escaped.replaceAll("$", () => "$$") : escaped}"`
}

/**
 * `omo daemon run` ensures the host and exits, the host detached; so each start of the unit is one ensure (oneshot),
 * run with the user's manager (`default.target`) and again on every cold wake (the device service's `systemctl start`).
 * Nothing re-runs it on a timer: a rerun of an ensure that exits 0 was a restart loop. `StartLimitIntervalSec=0` keeps
 * cold-wake starts from being rate-limited; `KillMode=process` leaves the host running when the ensure ends.
 * A oneshot has no start timeout by default, so a hung ensure would hold every later start (and the bootstrap's blocking
 * one) forever: ENSURE_TIMEOUT_SECONDS ends it as failed, above a handoff's drain of the old host plus the new boot.
 */
export const systemdSessionHostUnit = (launch: SessionHostLaunch): string =>
  [
    "[Unit]",
    "Description=OmO session host",
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    "Type=oneshot",
    `TimeoutStartSec=${ENSURE_TIMEOUT_SECONDS}`,
    `ExecStart=${launch.argv.map((arg) => systemdQuote(arg, true)).join(" ")}`,
    ...launch.env.map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`, false)}`),
    "KillMode=process",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n")

const xml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

/** Runs its ensure once at load and again on every cold wake (`launchctl kickstart`); never kept alive. */
export const launchdSessionHostPlist = (launch: SessionHostLaunch, label: string): string => {
  const argv = launch.argv.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")
  const env = launch.env
    .map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`)
    .join("\n")
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argv}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`
}
