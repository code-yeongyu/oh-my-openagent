import { chmod, copyFile, readFile, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { isPlainRecord } from "@oh-my-opencode/utils"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"

import { writeFileAtomic } from "./codex-config-atomic-write"

const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined
    throw error
  }
}

export const resolveClaudeHome = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAUDE_CONFIG_DIR?.trim() || join(userHomeDir(env), ".claude")

const slashed = (value: string): string => value.replaceAll("\\", "/")

/** Drops the hook commands that run a file below the legacy tree, then the groups and events left empty by that. */
function withoutLegacyHooks(hooks: Record<string, unknown>, claudeHome: string) {
  const roots = [`${slashed(claudeHome)}/omo/`, ...["~", "$HOME", "${HOME}"].map((home) => `${home}/.claude/omo/`)]
  const isLegacy = (hook: unknown): boolean => {
    if (!isPlainRecord(hook) || typeof hook["command"] !== "string") return false
    const command = slashed(hook["command"])
    return roots.some((root) => command.includes(root))
  }
  let removed = 0
  const kept = Object.entries(hooks).flatMap(([event, groups]): [string, unknown][] => {
    if (!Array.isArray(groups)) return [[event, groups]]
    let removedHere = 0
    const next = groups.flatMap((group: unknown) => {
      if (!isPlainRecord(group) || !Array.isArray(group["hooks"])) return [group]
      const rest = group["hooks"].filter((hook) => !isLegacy(hook))
      const gone = group["hooks"].length - rest.length
      removedHere += gone
      if (gone === 0) return [group]
      return rest.length === 0 ? [] : [{ ...group, hooks: rest }]
    })
    removed += removedHere
    return removedHere > 0 && next.length === 0 ? [] : [[event, next]]
  })
  return { hooks: Object.fromEntries(kept), removed }
}

async function readLegacyHooks(claudeHome: string) {
  const stamp = await readJsonFile(join(claudeHome, "omo", "lazycodex-install.json"))
  if (!isPlainRecord(stamp) || stamp["packageName"] !== "lazycodex-ai") return undefined
  const settingsPath = join(claudeHome, "settings.json")
  const settings = await readJsonFile(settingsPath)
  if (!isPlainRecord(settings) || !isPlainRecord(settings["hooks"])) return undefined
  const { hooks, removed } = withoutLegacyHooks(settings["hooks"], claudeHome)
  return removed === 0 ? undefined : { settingsPath, settings: { ...settings, hooks }, removed }
}

/** How many Claude Code hooks still run from a lazycodex-ai 4.x install, which nothing updates any more (#16690). */
export const countLegacyClaudeHooks = async (claudeHome: string): Promise<number> =>
  (await readLegacyHooks(claudeHome))?.removed ?? 0

/** Removes those hooks from Claude Code's settings after a backup. The old tree and every other hook stay. */
export async function removeLegacyClaudeHooks(
  claudeHome: string,
): Promise<{ readonly removed: number; readonly backupPath: string } | undefined> {
  const legacy = await readLegacyHooks(claudeHome)
  if (legacy === undefined) return undefined
  const { settingsPath } = legacy
  const backupPath = `${settingsPath}.backup-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`
  await copyFile(settingsPath, backupPath)
  const { mode } = await stat(settingsPath)
  await writeFileAtomic(settingsPath, `${JSON.stringify(legacy.settings, null, 2)}\n`)
  await chmod(settingsPath, mode)
  return { removed: legacy.removed, backupPath }
}

/** The installer's step. Only an install into the user's own `~/.codex` may change their Claude Code settings. */
export async function cleanLegacyClaudeInstall(input: {
  readonly codexHome: string
  readonly env: NodeJS.ProcessEnv
  readonly log: (line: string) => void
}): Promise<void> {
  if (resolve(input.codexHome) !== resolve(userHomeDir(input.env), ".codex")) return
  const claudeHome = resolveClaudeHome(input.env)
  try {
    const cleaned = await removeLegacyClaudeHooks(claudeHome)
    if (cleaned === undefined) return
    input.log(
      `Warning: removed ${cleaned.removed} hooks of an old lazycodex install from Claude Code (backup: ${cleaned.backupPath}). Its files stay in ${join(claudeHome, "omo")}`,
    )
  } catch (error) {
    input.log(`Warning: could not clean the hooks of an old lazycodex install in ${claudeHome}: ${String(error)}`)
  }
}
