import { existsSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

import { canonicalizeExistingOrNearestAncestor } from "../request-context.js"
import { WORKSPACE_MARKERS } from "./workspace-markers.js"

/** Read-only tools accept out-of-cwd files, so cwd cannot bound this search; the fallback keeps the server scoped to the file's own directory. */
export function findWorkspaceRootOutsideContext(directory: string): string {
  const marked = nearestMarkedAncestor(directory)
  if (marked !== undefined && !isSharedRoot(marked)) return marked
  const ancestor = nearestExistingAncestor(directory)
  const existing = realpathSync(ancestor)
  // Climbing from a missing directory to home would start a server there; the missing directory itself is refused at spawn.
  if (ancestor !== directory && isSharedRoot(existing)) return join(existing, relative(ancestor, directory))
  return existing
}

/** A volume, home or temp root holds unrelated projects: a stray marker there must not make a server index them all (#16434). */
export function isSharedRoot(directory: string): boolean {
  if (dirname(directory) === directory) return true
  return canonicalDirectories([...homeDirectories(), ...tempDirectories()]).some((root) =>
    isSameDirectory(root, directory),
  )
}

export function homeDirectories(): readonly string[] {
  const fromEnv = [process.env["HOME"], process.env["USERPROFILE"]]
  return [homedir(), ...fromEnv.filter((path): path is string => path !== undefined && isAbsolute(path))]
}

export function tempDirectories(): readonly string[] {
  return process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"]
}

/** A directory that cannot be resolved (no permission, a symlink loop) is kept as written, so one bad entry does not hide the rest. */
export function canonicalDirectories(directories: readonly string[]): readonly string[] {
  return directories.map((directory) => {
    try {
      return canonicalizeExistingOrNearestAncestor(directory)
    } catch (error) {
      if (error instanceof Error) return resolve(directory)
      throw error
    }
  })
}

/** Compares canonical paths. Node's realpath keeps the case it was given, so Windows paths are compared without it. */
export function isSameDirectory(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}

export function nearestMarkedAncestor(directory: string): string | undefined {
  let current = directory
  for (;;) {
    if (existsSync(current) && WORKSPACE_MARKERS.some((marker) => existsSync(join(current, marker)))) {
      return realpathSync(current)
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function nearestExistingAncestor(directory: string): string {
  let current = directory
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return current
    current = parent
  }
  return current
}
