import { readFileSync } from "node:fs"
import { userHomeDir } from "./agent-dir.js"
import { sessionHostUnitPath } from "./device-service-diagnostics.generated.js"

/**
 * omo#15401: while this agent dir's session host unit (`omo daemon run --pinned`) is installed, every start of the
 * operator host is pinned, so none idle-exits into a machine no remote thread_create can open a thread on.
 * The unit is the one of the device service instance the environment names (omo#16914), named by device-service-core
 * through the bundled sessionHostUnitPath; the agent dir line is a plain-JS twin of cold-wake/session-host-unit.ts
 * (bin/ ships unbuilt), and the test matches it against that renderer's output.
 */
const COLD_START_ENV = "SENPI_RPC_HOST_COLD_START"
const AGENT_DIR_ENV = "OMO_CODING_AGENT_DIR"

const systemdQuote = (value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`

const xml = (value) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

const agentDirLine = (platform, agentDir) =>
  platform === "darwin"
    ? `<key>${AGENT_DIR_ENV}</key>\n    <string>${xml(agentDir)}</string>\n`
    : `Environment=${systemdQuote(`${AGENT_DIR_ENV}=${agentDir}`)}\n`

function sessionHostUnitServes(env, agentDir, home, platform) {
  const path = sessionHostUnitPath(env, platform, home)
  if (path === undefined) return false
  try {
    return readFileSync(path, "utf8").includes(agentDirLine(platform, agentDir))
  } catch {
    return false
  }
}

export function withPinnedColdStart(env, agentDir, platform = process.platform) {
  if (env[COLD_START_ENV]) return env
  return sessionHostUnitServes(env, agentDir, userHomeDir(env, platform), platform)
    ? { ...env, [COLD_START_ENV]: "persistent" }
    : env
}
