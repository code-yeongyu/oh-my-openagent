import { lstat, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { findTomlSection } from "./toml-section-editor"

// Exact shipped TOMLs, newest first. Even a prompt edit retaining the original header is user-owned.
const librarianDigests = new Set([
  "8ad6aa534bc942e0d4acd43c16aab56f47ed8a90610f3459dc8a70d977d91cd7",
  "065e11abd54ef008c1abd62d3bba9a9a3301a3bf6c7a56d599d8b06311657213",
  "c4b3db5b0b3da941a3b401285e5252911eac5b7959f83c24ca390f8a3884b07e",
  "ee2518fcbe107028a64ee851d5acdef009482cacfdf2e7442265d4cc88d0355e",
  "30ad8466e73c6c14256f4aa4086a830929f0af78ba26cc75adb94d803b81c6e8",
  "208badb2edf81875145419f5080df747a318616bc803f8027c4ce26b8f11e67c",
  "59b0e8a9b82c9beab4f6527ff8c1174aefaa8c46ef6d34abb613cea5232b79dd",
  "e1805bb992efa8888f7585de810aa958810e6fe80693dbdff4f72fceb35009c4",
  "2fbbe21fedee671a590e648019d967b4a189ba94eb41abdac2721c26ad055c29",
])

export async function planLibrarianRetirement(
  config: string,
  codexHome: string,
): Promise<{
  readonly config: string
  readonly removeAfterWrite?: string
}> {
  const section = findTomlSection(config, "agents.librarian")
  const registration = '[agents.librarian]\nconfig_file = "./agents/librarian.toml"'
  if (section && section.text.trim().replaceAll("\r\n", "\n") !== registration) return { config }

  const agents = join(codexHome, "agents")
  const path = join(agents, "librarian.toml")
  const cleaned = section ? config.slice(0, section.start) + config.slice(section.end) : config
  if ((await exists(agents)) && !(await lstat(agents)).isDirectory()) return { config }
  if (!(await exists(path))) return { config: cleaned }
  if (!(await lstat(path)).isFile()) return { config }
  const content = (await readFile(path, "utf8")).replaceAll("\r\n", "\n")
  if (!librarianDigests.has(createHash("sha256").update(content).digest("hex"))) return { config }
  return { config: cleaned, removeAfterWrite: path }
}

const RETIRED_MANAGED_AGENT_FILES = [
  {
    fileName: "codex-ultrawork-reviewer.toml",
    requiredMarkers: [
      'name = "codex-ultrawork-reviewer"',
      'description = "Strict ultrawork verification reviewer.',
      'developer_instructions = """You are the ultrawork verification reviewer.',
    ],
  },
] as const

export async function purgeRetiredManagedAgentFiles(input: { readonly codexHome: string }): Promise<void> {
  const agentsDir = join(input.codexHome, "agents")
  if (!(await exists(agentsDir))) return

  for (const retiredAgent of RETIRED_MANAGED_AGENT_FILES) {
    const agentPath = join(agentsDir, retiredAgent.fileName)
    if (!(await exists(agentPath))) continue
    const agentStat = await lstat(agentPath)
    if (agentStat.isDirectory() && !agentStat.isSymbolicLink()) continue
    const content = await readTextIfExists(agentPath)
    if (content === null || !hasRequiredMarkers(content, retiredAgent.requiredMarkers)) continue
    await rm(agentPath, { force: true })
  }
}

function hasRequiredMarkers(content: string, markers: readonly string[]): boolean {
  return markers.every((marker) => content.includes(marker))
}

async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return null
    throw error
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") throw error
    return false
  }
}

function nodeErrorCode(error: unknown): string | null {
  if (!(error instanceof Error) || !("code" in error)) return null
  return typeof error.code === "string" ? error.code : null
}
