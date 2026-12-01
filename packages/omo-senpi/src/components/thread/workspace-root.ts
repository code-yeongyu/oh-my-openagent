/**
 * The workspace of a path, for thread scope checks: two paths share one workspace when they sit inside the same git work tree
 * (canonical `git rev-parse --show-toplevel` equality; linked work trees of one repository count as separate workspaces), and
 * when neither side is in git, when their realpath'd directories are equal.
 *
 * A directory's top level is cached process-wide: thread_list used to spawn git once per distinct thread cwd on every call
 * (95 cwds on a busy host: 17-34 s per listing). An entry lives ROOT_TTL_MS, is dropped as soon as its directory no longer
 * exists, and the cache holds at most ROOT_CACHE_MAX directories (least recently used out). A directory that does not exist is
 * never cached.
 */

import { execFileSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"

const ROOT_TTL_MS = 60_000
const ROOT_CACHE_MAX = 1024

type CachedRoot = { readonly root: string | null; readonly at: number }
const roots = new Map<string, CachedRoot>()

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function lookupWorktreeRoot(dir: string): string | null {
  try {
    const output = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      // git.exe is console-subsystem: without this each root lookup flashes a console window that
      // Windows foregrounds, stealing the user's focus (#8501).
      windowsHide: true,
    })
    const trimmed = output.trim()
    return trimmed.length === 0 ? null : trimmed
  } catch {
    return null
  }
}

export function gitWorktreeRoot(dir: string): string | null {
  if (!existsSync(dir)) {
    roots.delete(dir)
    return lookupWorktreeRoot(dir)
  }
  const now = Date.now()
  const hit = roots.get(dir)
  roots.delete(dir)
  if (hit !== undefined && now - hit.at < ROOT_TTL_MS) {
    roots.set(dir, hit)
    return hit.root
  }
  const root = lookupWorktreeRoot(dir)
  roots.set(dir, { root, at: now })
  if (roots.size > ROOT_CACHE_MAX) {
    const oldest = roots.keys().next()
    if (oldest.done !== true) roots.delete(oldest.value)
  }
  return root
}

export function sameWorkspace(entryCwd: string, callerRoot: string): boolean {
  const entryRoot = gitWorktreeRoot(entryCwd)
  const callerRootTop = gitWorktreeRoot(callerRoot)
  if (entryRoot !== null && callerRootTop !== null) {
    return canonicalPath(entryRoot) === canonicalPath(callerRootTop)
  }
  return canonicalPath(entryCwd) === canonicalPath(callerRoot)
}
