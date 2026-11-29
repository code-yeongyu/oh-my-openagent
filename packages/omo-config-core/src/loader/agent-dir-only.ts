import { join, resolve } from "node:path"
import { parseJsoncSafe } from "../internal/jsonc-parse"
import { DEFAULT_READ_FILE_SYSTEM, type OmoConfigEnv, type OmoConfigReadFileSystem } from "./types"

/** The engine's agent-dir names, most specific first (senpi `config.ts`). */
export const AGENT_DIR_ENV_NAMES = ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"] as const

/** The engine's `contextFiles.agentDirOnly` switch, most specific first (senpi `instruction-scope.ts`). */
export const AGENT_DIR_ONLY_ENV_NAMES = [
  "OMO_CONTEXT_FILES_AGENT_DIR_ONLY",
  "SENPI_CONTEXT_FILES_AGENT_DIR_ONLY",
  "PI_CONTEXT_FILES_AGENT_DIR_ONLY",
] as const

function envFlag(value: string | undefined): boolean | undefined {
  switch (value?.trim().toLowerCase()) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true
    case "0":
    case "false":
    case "no":
    case "off":
      return false
    default:
      return undefined
  }
}

/** The agent directory an engine started with an explicit one names, or undefined. */
export function explicitAgentDir(env: OmoConfigEnv = process.env): string | undefined {
  for (const name of AGENT_DIR_ENV_NAMES) {
    const configured = env[name]?.trim()
    if (configured) return resolve(configured)
  }
  return undefined
}

/**
 * omo#15455: whether the engine runs with instructions from its agent directory only, read as the engine reads it:
 * the first environment name with a recognised value, then `contextFiles.agentDirOnly` in the agent dir's own
 * `settings.jsonc` / `settings.json`. Under it the plugin takes nothing from the user's home: the omo config comes
 * from the agent directory, task children get no home skills, and the onboarding scan of past sessions is off.
 */
export function resolveAgentDirOnly(options: {
  readonly env?: OmoConfigEnv
  readonly agentDir?: string
  readonly fileSystem?: OmoConfigReadFileSystem
}): boolean {
  const env = options.env ?? process.env
  for (const name of AGENT_DIR_ONLY_ENV_NAMES) {
    const flag = envFlag(env[name])
    if (flag !== undefined) return flag
  }
  const agentDir = options.agentDir ?? explicitAgentDir(env)
  if (agentDir === undefined) return false
  const fileSystem = options.fileSystem ?? DEFAULT_READ_FILE_SYSTEM
  const file = [join(agentDir, "settings.jsonc"), join(agentDir, "settings.json")].find((path) =>
    fileSystem.existsSync(path),
  )
  if (file === undefined) return false
  let raw: string
  try {
    raw = fileSystem.readFileSync(file, "utf-8")
  } catch {
    return false
  }
  const parsed: unknown = parseJsoncSafe(raw).data
  if (typeof parsed !== "object" || parsed === null) return false
  const contextFiles: unknown = Reflect.get(parsed, "contextFiles")
  return typeof contextFiles === "object" && contextFiles !== null && Reflect.get(contextFiles, "agentDirOnly") === true
}
