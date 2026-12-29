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
  const { cwd, agentDir, settingsManager, origin } = input
  const load = (from: string, only = false) => {
    const scope = settingsManager.getInstructionScope(agentDir)
    return senpiBarrel().loadProjectContextFiles({
      cwd: from,
      agentDir,
      ...settingsManager.getSettings().contextFiles,
      globalPath: settingsManager.getGlobalContextFilePath(),
      instructionScope: only ? { ...scope, stopAt: scopeKey(from) } : scope,
    })
  }
  // The folders above a clone are not the checkout's, and `stopAt` may lie on none of them: without a checkout to walk
  // from (it was deleted, or the record predates `context_origin`), a resumed child reads the clone's own folder only.
  const hasCheckout = origin !== undefined && origin.repoRoot !== cwd && existsSync(origin.repoRoot)
  const files = hasCheckout ? load(origin.cwd) : load(cwd, origin !== undefined)
  for (const diagnostic of files.diagnostics) {
    log("senpi-task child context file limited", { path: diagnostic.path, message: diagnostic.message })
  }
  if (!hasCheckout) return [...files]

  const root = realpathSync.native(origin.repoRoot)
  const clone = realpathSync.native(cwd)
  return files.map((file) => {
    const place = placeInRepo(file.path, root)
    if (place === undefined) return file
    const folder = join(cwd, dirname(place.path))
    if (!existsSync(folder)) return file
    const own = load(folder, true).find((candidate) => dirname(candidate.path) === folder)
    // A link out of the clone is not followed: the checkout's text stands.
    if (own === undefined || !isInside(clone, realpathSync.native(own.path))) return file
    if (readFileSync(own.path, "utf8") === readFileSync(file.path, "utf8")) return { ...file, path: own.path }
    // The link itself lies outside the repository, so nothing in the clone stands for it.
    if (place.linked) return file
    // An ignored file, such as a personal AGENTS.override.md, may be missing in the clone; it still replaces what is there.
    const ignored =
      !existsSync(join(folder, basename(file.path))) && existsSync(join(dirname(file.path), basename(own.path)))
    if (ignored) return { ...file, path: own.path }
    // The child changed its copy before a resume. What it wrote never becomes the user's own instructions.
    return file.scope === "user" ? file : own
  })
}

/** Where a file lies below the repository root; `linked` when it lies outside and only links to a file inside. */
function placeInRepo(path: string, root: string): { readonly path: string; readonly linked: boolean } | undefined {
  const named = join(realpathSync.native(dirname(path)), basename(path))
  if (isInside(root, named)) return { path: relative(root, named), linked: false }
  const target = realpathSync.native(path)
  return isInside(root, target) ? { path: relative(root, target), linked: true } : undefined
}

function isInside(root: string, path: string): boolean {
  const rest = relative(root, path)
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

/** The engine compares `stopAt` with a real path, in lower case on Windows. */
function scopeKey(path: string): string {
  const real = realpathSync.native(path)
  return process.platform === "win32" ? real.toLowerCase() : real
}
