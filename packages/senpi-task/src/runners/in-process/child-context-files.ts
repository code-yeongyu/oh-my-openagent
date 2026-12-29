import { existsSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path"

import type { SettingsManager } from "@code-yeongyu/senpi"

import { log } from "@oh-my-opencode/utils"

import { senpiBarrel } from "../../lazy/senpi-barrel"
import type { ChildContextOrigin } from "../../state"

type ContextFile = ReturnType<ReturnType<typeof senpiBarrel>["loadProjectContextFiles"]>[number]

export type ChildContextFilesInput = {
  readonly cwd: string
  readonly agentDir: string
  readonly settingsManager: SettingsManager
  readonly origin?: ChildContextOrigin
}

/**
 * The instruction files a session started in the child's folder reads (#18158), found by the engine's own loader so its
 * `contextFiles` boundary and size limits hold. An isolated child runs in a clone that has none of the checkout's parent
 * folders above it, so the walk starts at `origin`; a file of the repository is then named by its path in the clone,
 * which is the path the engine's rules builtin compares before it adds the file again.
 */
export function readChildContextFiles(input: ChildContextFilesInput): ContextFile[] {
  const { cwd, agentDir, settingsManager } = input
  // A child can be resumed after its checkout was deleted; its clone still holds the repository's own files.
  const origin = input.origin !== undefined && existsSync(input.origin.repoRoot) ? input.origin : undefined
  const load = (from: string, stopAt?: string) => {
    const scope = settingsManager.getInstructionScope(agentDir)
    return senpiBarrel().loadProjectContextFiles({
      cwd: from,
      agentDir,
      ...settingsManager.getSettings().contextFiles,
      globalPath: settingsManager.getGlobalContextFilePath(),
      instructionScope: stopAt === undefined ? scope : { ...scope, stopAt },
    })
  }
  const files = load(origin?.cwd ?? cwd)
  for (const diagnostic of files.diagnostics) {
    log("senpi-task child context file limited", { path: diagnostic.path, message: diagnostic.message })
  }
  if (origin === undefined) return [...files]
  return files.map((file) => {
    const path = pathInClone(file.path, origin.repoRoot, cwd)
    const text = path === undefined ? undefined : readText(path)
    if (path === undefined || text === undefined) return file
    if (text === readText(file.path)) return { ...file, path }
    // A resumed child may have changed its own copy: its text counts, cut by the same per-file limit.
    // A link out of the clone is not followed: the checkout's text stands.
    if (!isInside(realpathSync(cwd), realpathSync(path))) return file
    const own = load(dirname(path), realpathSync(dirname(path))).find((candidate) => candidate.path === path)
    return own ?? file
  })
}

function pathInClone(path: string, repoRoot: string, clone: string): string | undefined {
  const root = realpathSync(repoRoot)
  const folder = realpathSync(dirname(path))
  return isInside(root, folder) ? join(clone, relative(root, folder), basename(path)) : undefined
}

function isInside(root: string, path: string): boolean {
  const rest = relative(root, path)
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}
