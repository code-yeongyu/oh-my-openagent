import { readFileSync } from "node:fs"
import { join } from "node:path"
import { userHomeDir } from "./agent-dir.js"

/**
 * omo#15401: while this agent dir's session host unit (`omo daemon run --pinned`) is installed, every start of the
 * operator host is pinned, so none idle-exits into a machine no remote thread_create can open a thread on.
 * Plain-JS twin of device-service-core cold-wake/session-host-unit.ts (bin/ ships unbuilt); the test matches this
 * against that renderer's output.
 */
const COLD_START_ENV = "SENPI_RPC_HOST_COLD_START"
const AGENT_DIR_ENV = "OMO_CODING_AGENT_DIR"

const systemdQuote = (value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`

const xml = (value) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

function unitFor(home, platform, agentDir) {
  if (platform === "linux")
    return {
      path: join(home, ".config", "systemd", "user", "omo-session-host.service"),
      names: `Environment=${systemdQuote(`${AGENT_DIR_ENV}=${agentDir}`)}\n`,
    }
  if (platform === "darwin")
    return {
      path: join(home, "Library", "LaunchAgents", "ai.omo.session-host.plist"),
      names: `<key>${AGENT_DIR_ENV}</key>\n    <string>${xml(agentDir)}</string>\n`,
    }
  return undefined
}

function sessionHostUnitServes(agentDir, home, platform) {
  const unit = unitFor(home, platform, agentDir)
  if (unit === undefined) return false
  try {
    return readFileSync(unit.path, "utf8").includes(unit.names)
  } catch {
    return false
  }
}

export function withPinnedColdStart(env, agentDir, platform = process.platform) {
  if (env[COLD_START_ENV]) return env
  return sessionHostUnitServes(agentDir, userHomeDir(env, platform), platform)
    ? { ...env, [COLD_START_ENV]: "persistent" }
    : env
}
