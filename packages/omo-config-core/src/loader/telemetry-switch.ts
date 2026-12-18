import { userInfo } from "node:os"
import { join, resolve } from "node:path"

import { parseJsoncSafe } from "../internal/jsonc-parse"
import { DEFAULT_READ_FILE_SYSTEM, type OmoConfigEnv, type OmoConfigReadFileSystem } from "./types"

/**
 * The one persisted telemetry off-switch every OmO product reads (#15899): `"telemetry": { "enabled": false }` at the
 * root of the user's own `~/.omo/omo.jsonc` (or `~/.omo/omo.json` when there is no `.jsonc`).
 *
 * It is a hard off. Every product already reads this file, so it is the one place a user can set once; a project
 * file, a profile (the Desktop app writes `profiles.omo-desktop`), or a product's own key (`[opencode].telemetry`)
 * can add an opt-out but never turn this one back on. Only the root key counts, and only in the home `.omo`
 * directory: an engine run with its own agent directory still belongs to the same person on the same machine.
 * A missing or unreadable file, a parse error, or any other value means the switch is not set; the other gates
 * (environment opt-outs, consent, the merged config) still decide.
 */
export function isTelemetrySwitchedOffInUserConfig(
  env: OmoConfigEnv = process.env,
  fileSystem: OmoConfigReadFileSystem = DEFAULT_READ_FILE_SYSTEM,
): boolean {
  try {
    const omoHome = env["OMO_HOME"]?.trim()
    const directory = omoHome ? resolve(omoHome) : join(env.HOME ?? env.USERPROFILE ?? userInfo().homedir, ".omo")
    const jsoncPath = join(directory, "omo.jsonc")
    const path = fileSystem.existsSync(jsoncPath) ? jsoncPath : join(directory, "omo.json")
    if (!fileSystem.existsSync(path)) return false
    const { data } = parseJsoncSafe<unknown>(fileSystem.readFileSync(path, "utf-8"))
    if (data === null || typeof data !== "object" || Array.isArray(data)) return false
    const telemetry = (data as Record<string, unknown>)["telemetry"]
    if (telemetry === null || typeof telemetry !== "object" || Array.isArray(telemetry)) return false
    return (telemetry as Record<string, unknown>)["enabled"] === false
  } catch {
    return false
  }
}
