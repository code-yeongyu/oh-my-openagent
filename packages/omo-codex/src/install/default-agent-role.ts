import { createHash } from "node:crypto"
import { lstat, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { readCodexConfig, writeCodexConfig, writeFileAtomic } from "./codex-config-atomic-write"
import { hasForeignAgentRegistration } from "./codex-config-agents"
import { parseAgentHeaderName, splitTomlSections } from "./codex-config-toml-sections"
import type { LinkedAgent } from "./link-cached-plugin-agents"

const REGISTRATION = { name: "default", configFile: "./agents/default.toml" }

export const defaultAgentRolePath = (codexHome: string): string => join(codexHome, "agents", "default.toml")
const receiptPath = (codexHome: string): string => join(codexHome, "agents", ".lazycodex-default.sha256")

/**
 * Whose the default role is. A receipt of the exact installed bytes distinguishes ours from user customization: never
 * claim an existing default merely because it has our name or a familiar model. A receipt without a role is our leftover.
 */
export async function defaultAgentRoleOwner(codexHome: string): Promise<"nobody" | "installer" | "user"> {
  const digest = await readIfPresent(receiptPath(codexHome))
  const entry = await lstat(defaultAgentRolePath(codexHome)).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    throw error
  })
  if (entry === null) return digest === null ? "nobody" : "installer"
  if (!entry.isFile()) return "user"
  return digest === hash(await readFile(defaultAgentRolePath(codexHome), "utf8")) ? "installer" : "user"
}

/** The config without our registration of the default role. One that names another file is not ours. */
export function withoutDefaultAgentRole(config: string): string {
  if (hasForeignAgentRegistration(config, REGISTRATION)) return config
  return splitTomlSections(config)
    .filter((section) => section.header === null || parseAgentHeaderName(section.header) !== REGISTRATION.name)
    .map((section) => section.text)
    .join("")
}

/** Only for a role whose owner is the installer. */
export async function removeDefaultAgentRole(codexHome: string): Promise<void> {
  await rm(defaultAgentRolePath(codexHome), { force: true })
  await rm(receiptPath(codexHome), { force: true })
}

export async function installDefaultAgentRole(input: {
  readonly codexHome: string
  readonly worker: LinkedAgent
  readonly enabled: boolean
}): Promise<LinkedAgent | null> {
  const target = defaultAgentRolePath(input.codexHome)
  const configPath = join(input.codexHome, "config.toml")
  const config = readCodexConfig(configPath) ?? ""
  const owner = await defaultAgentRoleOwner(input.codexHome)

  if (!input.enabled) {
    if (owner === "installer") {
      const next = withoutDefaultAgentRole(config)
      if (next !== config) writeCodexConfig(configPath, next)
      await removeDefaultAgentRole(input.codexHome)
    }
    return null
  }
  if (owner === "user" || hasForeignAgentRegistration(config, REGISTRATION)) {
    throw new Error(
      "Preserved user-owned agents.default / agents/default.toml. Move it aside to install the LazyCodex fallback, or set [codex].agents.default.disable = true in omo.jsonc. Explicit LazyCodex roles remain required.",
    )
  }
  const worker = await readFile(input.worker.path, "utf8")
  const content = worker.replace(/^name\s*=\s*["']lazycodex-worker-medium["']\s*$/m, 'name = "default"')
  if (content === worker) throw new Error("Cannot derive default: medium worker has no matching internal name")
  await writeFileAtomic(target, content)
  await writeFileAtomic(receiptPath(input.codexHome), hash(content))
  return { name: "default.toml", path: target, target: input.worker.target }
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    throw error
  }
}

function hash(content: string): string {
  return createHash("sha256").update(content).digest("hex")
}
