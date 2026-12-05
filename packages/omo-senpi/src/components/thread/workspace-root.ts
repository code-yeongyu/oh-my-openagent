/**
 * The workspace of a path, for thread scope checks: two paths share one workspace when they sit inside the same git work tree
 * (canonical `git rev-parse --show-toplevel` equality; linked work trees of one repository count as separate workspaces), and
 * when neither side is in git, when their realpath'd directories are equal.
 *
 * A directory's top level is cached process-wide: thread_list used to spawn git once per distinct thread cwd on every call
 * (95 cwds on a busy host: 17-34 s per listing). An entry lives ROOT_TTL_MS, is dropped as soon as its directory no longer
 * exists, and the cache holds at most ROOT_CACHE_MAX directories (least recently used out). A directory that does not exist is
 * never cached.
 *
 * git is asked only for a directory with a repository above it (`insideGitRepository`): every other directory has no top
 * level by git's own discovery rules, so it costs no process. A git spawn per directory was 50-120 ms on Windows, and the
 * spawned git held the directory open, so a caller removing it right after could hit EBUSY (#16243).
 */

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path"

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

/** A `.git` directory, or a worktree `.git` file whose `gitdir:` target still exists (a pruned worktree leaves a dangling one). */
function liveGitEntry(dir: string, readGitFile: (path: string) => string): boolean {
  const entry = join(dir, ".git")
  if (!existsSync(entry)) return false
  if (statSync(entry).isDirectory()) return true
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(readGitFile(entry))?.[1]
  return target !== undefined && existsSync(resolve(dir, target))
}

/**
 * Structural, locale-independent: a repository is an explicit GIT_DIR or a live `.git` entry at or above `dir`. The walk
 * stops below GIT_CEILING_DIRECTORIES, as git's own discovery does. Pass the physical path when git is run with `-C dir`:
 * git changes into the directory first, so it discovers from the realpath. A failed file-system read throws.
 */
export function insideGitRepository(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  readGitFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): boolean {
  if (env.GIT_DIR) return true
  const ceilings = new Set(
    (env.GIT_CEILING_DIRECTORIES ?? "")
      .split(delimiter)
      .filter((path) => isAbsolute(path))
      .map((path) => resolve(path)),
  )
  for (let current = resolve(dir); ; current = dirname(current)) {
    if (liveGitEntry(current, readGitFile)) return true
    if (dirname(current) === current || ceilings.has(dirname(current))) return false
  }
}

function lookupWorktreeRoot(dir: string): string | null {
  try {
    if (!insideGitRepository(realpathSync(dir), process.env)) return null
  } catch {
    // A directory that cannot be resolved or walked is left to git, which answers for it as before.
  }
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
