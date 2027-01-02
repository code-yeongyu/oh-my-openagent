/**
 * `omo telemetry off|on|status`: the one persisted telemetry switch (#15899), `telemetry.enabled` at the root of the
 * user's `~/.omo/omo.jsonc`. Every OmO product reads that key (omo-config-core `isTelemetrySwitchedOffInUserConfig`),
 * and `false` there is a hard off no project file or profile turns back on. The edit keeps the file's own text.
 */

import {
  closeSync,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { userInfo } from "node:os"
import { join } from "node:path"
import { omoHomeDir } from "./agent-dir.js"
import { JsoncEditRefusal, setJsoncMember } from "./jsonc-edit.js"
import { parseJsonc } from "./jsonc.js"

const TELEMETRY_USAGE = [
  "usage: omo telemetry <off|on|status>",
  "",
  "  off     turn telemetry off in every OmO product (writes telemetry.enabled: false to ~/.omo/omo.jsonc)",
  "  on      turn the switch back on (writes telemetry.enabled: true)",
  "  status  show the switch",
  "",
  "DO_NOT_TRACK=1 and the other environment opt-outs still turn telemetry off for the processes that inherit them.",
].join("\n")

function userConfigPath(env) {
  const directory = omoHomeDir(env, env.HOME ?? env.USERPROFILE ?? userInfo().homedir)
  const jsonc = join(directory, "omo.jsonc")
  if (existsSync(jsonc)) return jsonc
  const json = join(directory, "omo.json")
  return existsSync(json) ? json : jsonc
}

function readSwitch(text) {
  const document = parseJsonc(text)
  const telemetry = document !== null && typeof document === "object" ? document.telemetry : undefined
  return telemetry !== null && typeof telemetry === "object" ? telemetry.enabled : undefined
}

function writeSwitch(path, enabled) {
  const existed = existsSync(path)
  if (existed && lstatSync(path).isSymbolicLink()) throw new JsoncEditRefusal(`${path} is a symbolic link`)
  const text = existed ? readFileSync(path, "utf8") : "{}\n"
  const next = setJsoncMember(text, ["telemetry"], "enabled", enabled)
  mkdirSync(join(path, ".."), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  const mode = existed ? statSync(path).mode & 0o777 : 0o600
  const file = openSync(temporary, "wx", mode)
  try {
    writeFileSync(file, next)
    // The open mode is masked by the umask (#16632). Changed through the descriptor, a file swapped in at this path keeps its own mode.
    fchmodSync(file, mode)
  } finally {
    closeSync(file)
  }
  renameSync(temporary, path)
}

/** Runs the verb in `args` (argv after `telemetry`); returns the exit code. */
export function runTelemetryCommand(args, { env = process.env, out = console.log, error = console.error } = {}) {
  const [verb, ...rest] = args
  if (verb === "help" || verb === "--help" || verb === "-h") {
    out(TELEMETRY_USAGE)
    return 0
  }
  if (!["off", "on", "status"].includes(verb) || rest.length > 0) {
    error(TELEMETRY_USAGE)
    return 2
  }
  const path = userConfigPath(env)
  try {
    if (verb !== "status") writeSwitch(path, verb === "on")
    const value = existsSync(path) ? readSwitch(readFileSync(path, "utf8")) : undefined
    out(
      value === false
        ? `telemetry switch: off, so no OmO product sends telemetry (telemetry.enabled is false in ${path})`
        : `telemetry switch: not off (telemetry.enabled is ${value === undefined ? "not set" : String(value)} in ${path}); each product's consent and settings decide. Turn everything off with: omo telemetry off`,
    )
    return 0
  } catch (cause) {
    const reason = cause instanceof JsoncEditRefusal ? cause.message : "the file could not be read or written"
    error(`omo telemetry: ${path}: ${reason}`)
    return 1
  }
}
