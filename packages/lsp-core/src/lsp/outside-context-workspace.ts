import { existsSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"

import { canonicalizeExistingOrNearestAncestor } from "../request-context.js"
import { WORKSPACE_MARKERS } from "./workspace-markers.js"

/** Read-only tools accept out-of-cwd files, so cwd cannot bound this search; the fallback keeps the server scoped to the file's own directory. */
export function findWorkspaceRootOutsideContext(directory: string): string {
  const marked = nearestMarkedAncestor(directory)
  if (marked !== undefined && !isSharedRoot(marked)) return marked
  return realpathSync(nearestExistingAncestor(directory))
}

/** A volume, home or temp root holds unrelated projects: a stray marker there must not make a server index them all (#16434). */
export function isSharedRoot(directory: string): boolean {
  if (dirname(directory) === directory) return true
  const path = comparablePath(directory)
  return [...homeDirectories(), ...tempDirectories()].some(
    (root) => comparablePath(canonicalizeExistingOrNearestAncestor(root)) === path,
  )
}

export function homeDirectories(): readonly string[] {
  const fromEnv = [process.env["HOME"], process.env["USERPROFILE"]]
  return [homedir(), ...fromEnv.filter((path): path is string => path !== undefined && isAbsolute(path))]
}

export function tempDirectories(): readonly string[] {
  return process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"]
}

function comparablePath(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path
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
