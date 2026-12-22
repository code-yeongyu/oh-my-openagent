import { readFile, realpath, stat, unlink, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { isPlainRecord } from "@oh-my-opencode/utils"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"

import { writeFileAtomic } from "./codex-config-atomic-write"

type Env = { readonly [key: string]: string | undefined }

// One line, one command: an unquoted word holds no shell operator, so a command chained to an old hook never matches.
const LEGACY_HOOK =
  /^[ \t]*(?:"[^"`$\r\n]*[\\/]node(?:\.exe)?"|(?:[^\s"'`$;&|<>()]*[\\/])?node(?:\.exe)?)[ \t]+(?:"((?:\$HOME|\$\{HOME\})?[^"`$\r\n]+)"|'([^'\r\n]+)'|((?:"?\$(?:HOME|\{HOME\})"?)?[^\s"'`$;&|<>()]+))(?:[ \t]+[\w./:=-]+)*[ \t]*$/i
const LEGACY_FOLDER = /(?:\.claude|CLAUDE_CONFIG_DIR)[}%]?\/+omo(?![\w.-])/i

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

export const resolveClaudeHome = (env: Env = process.env): string =>
  resolve(env["CLAUDE_CONFIG_DIR"]?.trim() || join(userHomeDir(env), ".claude"))

export const isDefaultCodexHome = (codexHome: string, env: Env = process.env): boolean =>
  resolve(codexHome) === resolve(userHomeDir(env), ".codex")

const comparable = (path: string): string => {
  const slashed = path.replaceAll("\\", "/")
  return process.platform === "win32" ? slashed.toLowerCase() : slashed
}

/** True only for one plain `node <script>` call whose script lies in the legacy tree: anything else may be the user's. */
function runsLegacyScript(command: string, claudeHome: string, env: Env): boolean {
  const match = LEGACY_HOOK.exec(command)
  const script = match?.[1] ?? match?.[2] ?? match?.[3]
  if (script === undefined) return false
  const home = userHomeDir(env)
  const path = script.replaceAll('"', "").replace(/^(?:~|\$HOME|\$\{HOME\})(?=[\\/])/, () => home)
  return isAbsolute(path) && comparable(resolve(path)).startsWith(`${comparable(join(claudeHome, "omo"))}/`)
}

/** Whether a command names the legacy folder in any spelling. This only decides what is reported, never what is removed. */
function mentionsLegacyFolder(command: string, claudeHomes: readonly string[], env: Env): boolean {
  const home = userHomeDir(env)
  const plain = command
    .replaceAll(/["']/g, "")
    .replaceAll(/(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)(?=[\\/])/g, () => home)
  if (LEGACY_FOLDER.test(plain.replaceAll("\\", "/"))) return true
  return claudeHomes.some((claudeHome) =>
    comparable(plain)
      .split(comparable(join(claudeHome, "omo")))
      .slice(1)
      .some((rest) => !/^[\w.-]/.test(rest)),
  )
}

/** Drops the legacy hook commands, then the groups and events left empty by that. */
function withoutLegacyHooks(hooks: Record<string, unknown>, claudeHome: string, realClaudeHome: string, env: Env) {
  let removed = 0
  let unclear = 0
  const isLegacy = (hook: unknown): boolean => {
    if (!isPlainRecord(hook) || typeof hook["command"] !== "string") return false
    if (runsLegacyScript(hook["command"], claudeHome, env)) return true
    if (mentionsLegacyFolder(hook["command"], [claudeHome, realClaudeHome], env)) unclear += 1
    return false
  }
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
  return { hooks: Object.fromEntries(kept), removed, unclear }
}

async function readLegacyHooks(claudeHome: string, env: Env) {
  const stampText = await readIfPresent(join(claudeHome, "omo", "lazycodex-install.json"))
  if (stampText === undefined) return undefined
  const stamp: unknown = JSON.parse(stampText)
  if (!isPlainRecord(stamp) || stamp["packageName"] !== "lazycodex-ai") return undefined
  const settingsPath = join(claudeHome, "settings.json")
  const text = await readIfPresent(settingsPath)
  if (text === undefined) return undefined
  const settings: unknown = JSON.parse(text)
  if (!isPlainRecord(settings) || !isPlainRecord(settings["hooks"])) return undefined
  const { hooks, removed, unclear } = withoutLegacyHooks(settings["hooks"], claudeHome, await realpath(claudeHome), env)
  return { settingsPath, text, settings: { ...settings, hooks }, removed, unclear }
}

/**
 * The Claude Code hooks that still run from a lazycodex-ai 4.x install, which nothing updates any more (#16690).
 * `unclear` ones only mention its folder: they may be the user's, so they are reported and never removed.
 */
export async function findLegacyClaudeHooks(
  claudeHome: string,
  env: Env = process.env,
): Promise<{ readonly removable: number; readonly unclear: number }> {
  const legacy = await readLegacyHooks(claudeHome, env)
  return { removable: legacy?.removed ?? 0, unclear: legacy?.unclear ?? 0 }
}

/** Removes those hooks from Claude Code's settings after a backup. The old tree and every other hook stay. */
export async function removeLegacyClaudeHooks(
  claudeHome: string,
  env: Env = process.env,
): Promise<{ readonly removed: number; readonly backupPath: string } | undefined> {
  const legacy = await readLegacyHooks(claudeHome, env)
  if (legacy === undefined || legacy.removed === 0) return undefined
  const { settingsPath, text } = legacy
  const mode = (await stat(settingsPath)).mode & 0o777
  const backupPath = `${settingsPath}.backup-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`
  await writeFile(backupPath, text, { mode, flag: "wx" })
  if ((await readIfPresent(settingsPath)) !== text) {
    await unlink(backupPath)
    throw new Error(`${settingsPath} changed while it was being cleaned; run the command again`)
  }
  await writeFileAtomic(settingsPath, `${JSON.stringify(legacy.settings, null, 2)}\n`, mode)
  return { removed: legacy.removed, backupPath }
}

/**
 * The install and uninstall step; its caller shows the returned notices. Only a run on the user's own `~/.codex` may
 * change their Claude Code settings, and a failure here never fails that run.
 */
export async function cleanLegacyClaudeInstall(codexHome: string, env: Env): Promise<readonly string[]> {
  if (!isDefaultCodexHome(codexHome, env)) return []
  const claudeHome = resolveClaudeHome(env)
  try {
    const { unclear } = await findLegacyClaudeHooks(claudeHome, env)
    const cleaned = await removeLegacyClaudeHooks(claudeHome, env)
    const folder = join(claudeHome, "omo")
    return [
      ...(cleaned === undefined
        ? []
        : [
            `Removed ${cleaned.removed} hook(s) of an old lazycodex install from Claude Code (backup: ${cleaned.backupPath}). Its files stay in ${folder}`,
          ]),
      ...(unclear === 0
        ? []
        : [
            `Kept ${unclear} Claude Code hook(s) that mention the old lazycodex install in ${folder}. Check them by hand`,
          ]),
    ]
  } catch (error) {
    return [`Could not clean the hooks of an old lazycodex install in ${claudeHome}: ${String(error)}`]
  }
}
