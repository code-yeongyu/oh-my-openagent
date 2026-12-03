import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "../fs/resilient"
import { join } from "node:path"
import { resolveHooksDir } from "../git/git-dir"
import { COMMIT_MSG_HOOK_SCRIPT, type MemoryHookChecker, withMemoryHookChecker } from "./hooks-commit-msg"
import { POST_COMMIT_HOOK_SCRIPT, PRE_COMMIT_HOOK_SCRIPT } from "./hooks-scripts"

export type { MemoryHookChecker } from "./hooks-commit-msg"
export { resolveCommonGitDir, resolveHooksDir } from "../git/git-dir"

const HOOK_MODE = 0o700
// The header line every hook script omo has installed carries, from the memory-core port onward (git history holds no
// other): pre-commit and post-commit, then commit-msg. A hook is omo's only when one of its lines IS one of these, so
// a user's hook that merely mentions the phrase is foreign and never rewritten.
const OMO_HOOK_HEADERS: ReadonlySet<string> = new Set([
  "# Installed by omo memory-core. Do not edit by hand - regenerated on startup.",
  "# Refuse a hand-written claim receipt header in memory notes. Installed by omo memory-core; regenerated on startup.",
])

const isOmoHook = (script: string): boolean => script.split(/\r?\n/).some((line) => OMO_HOOK_HEADERS.has(line))
const CHECKER_LINE_RE = /^omo_hook_(runtime|script)='((?:[^']|'\\'')*)'$/gm

export interface InstalledHook {
  name: "pre-commit" | "commit-msg" | "post-commit"
  path: string
  /**
   * `written`: the omo hook was missing or stale and now holds this release's script. `current`: it already did.
   * `foreign`: a hook omo did not install sits there; it is left exactly as it is.
   */
  status: "written" | "current" | "foreign"
}

const hookScripts = (
  checker: MemoryHookChecker | undefined,
): readonly { name: InstalledHook["name"]; script: string }[] => [
  { name: "pre-commit", script: withMemoryHookChecker(PRE_COMMIT_HOOK_SCRIPT, "pre-commit", checker) },
  { name: "commit-msg", script: withMemoryHookChecker(COMMIT_MSG_HOOK_SCRIPT, "commit-msg", checker) },
  { name: "post-commit", script: POST_COMMIT_HOOK_SCRIPT },
]

/**
 * Install the memory hooks into `repoPath`: a missing, empty or stale omo hook is replaced by this release's
 * script, a hook omo did not install is reported as `foreign` and left alone. Linked worktrees resolve to the
 * shared hooks directory of the main repository, which is where git actually looks for them. The engine passes
 * its `checker` so the hooks validate staged notes with the TypeScript reader.
 */
export function installHooks(
  repoPath: string,
  options: { readonly checker?: MemoryHookChecker } = {},
): InstalledHook[] {
  return syncMemoryHooks(repoPath, { checker: options.checker, installMissing: true })
}

/**
 * The migration every memory writer runs before it commits (#12221): an omo hook an older release installed is
 * rewritten to this release's script, so the hook and the writers always enforce the same rule. A repository with no
 * hooks gets none, and a foreign hook is left alone. The hooks run the writer's own engine `checker` when it is
 * given; only without one do they keep the checker the old hook names, which a hand-edited hook could have chosen.
 */
export function migrateMemoryHooks(
  repoPath: string,
  options: { readonly checker?: MemoryHookChecker } = {},
): InstalledHook[] {
  return syncMemoryHooks(repoPath, { checker: options.checker, installMissing: false })
}

function syncMemoryHooks(
  repoPath: string,
  options: { readonly checker: MemoryHookChecker | undefined; readonly installMissing: boolean },
): InstalledHook[] {
  const hooksDir = resolveHooksDir(repoPath)
  if (!options.installMissing && !existsSync(hooksDir)) return []
  mkdirSync(hooksDir, { recursive: true })
  const installed = readInstalled(hooksDir)
  const checker = options.checker ?? installedChecker(installed)

  return hookScripts(checker).flatMap(({ name, script }): InstalledHook[] => {
    const path = join(hooksDir, name)
    const current = installed.get(name)
    if (current === undefined && !options.installMissing) return []
    if (current !== undefined && current.trim() !== "" && !isOmoHook(current))
      return [{ name, path, status: "foreign" }]
    if (current === script) return [{ name, path, status: "current" }]
    replaceAtomically(path, script)
    return [{ name, path, status: "written" }]
  })
}

function readInstalled(hooksDir: string): Map<string, string> {
  const installed = new Map<string, string>()
  for (const name of ["pre-commit", "commit-msg", "post-commit"]) {
    const path = join(hooksDir, name)
    if (existsSync(path)) installed.set(name, readFileSync(path, "utf8"))
  }
  return installed
}

// The checker block withMemoryHookChecker wrote into an omo hook, read back so a migration keeps it.
function installedChecker(installed: ReadonlyMap<string, string>): MemoryHookChecker | undefined {
  for (const script of installed.values()) {
    if (!isOmoHook(script)) continue
    const values = new Map(
      [...script.matchAll(CHECKER_LINE_RE)].map((match) => [match[1], (match[2] ?? "").replaceAll("'\\''", "'")]),
    )
    const execPath = values.get("runtime")
    const checkerScript = values.get("script")
    if (execPath !== undefined && checkerScript !== undefined) return { execPath, script: checkerScript }
  }
  return undefined
}

// A concurrent `git commit` reads either the old hook or the new one, never a half-written file.
function replaceAtomically(path: string, script: string): void {
  const temp = `${path}.omo-${process.pid}-${Date.now().toString(36)}.tmp`
  try {
    writeFileSync(temp, script, "utf8")
    chmodSync(temp, HOOK_MODE)
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}
