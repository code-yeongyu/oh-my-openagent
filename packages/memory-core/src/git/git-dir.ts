import { memoryGitEnvironment } from "./exec-environment"
import { spawnGitSync } from "./git-sync-spawn"
import { existsSync, lstatSync, readFileSync, statSync } from "../fs/resilient"
import path, { dirname, join } from "node:path"

/**
 * Resolve the common git directory for a repository or linked worktree.
 *
 * `.git` is a directory in a normal clone and a `gitdir:` pointer file inside
 * a linked worktree; worktrees share the hooks of the common git directory.
 *
 * This lives in `git/` rather than `memfs/hooks.ts` so both the git command
 * boundary (`exec.ts`, omo #12367) and the hook installer can use it:
 * `memfs/hooks.ts` reaches `git/` through `sync/mirror`, so importing the
 * resolver from there would cycle back into this package's git barrel.
 */
export function resolveCommonGitDir(repoPath: string): string {
  const dotGit = join(repoPath, ".git")
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return dotGit

  const pointer = readFileSync(dotGit, "utf8").trim()
  const match = /^gitdir:\s*(.+)$/.exec(pointer)
  if (!match?.[1]) return dotGit

  const gitDir = resolveGitPath(repoPath, match[1])
  const commonDirFile = join(gitDir, "commondir")
  if (!existsSync(commonDirFile)) return gitDir
  return resolveGitPath(gitDir, readFileSync(commonDirFile, "utf8"))
}

/** Resolve the hooks directory for a repository or linked worktree. */
export function resolveHooksDir(repoPath: string): string {
  return join(resolveCommonGitDir(repoPath), "hooks")
}

/** Git returns forward slashes even for absolute Windows paths. Keep repository-relative note names untouched. */
export function resolveGitPath(base: string, output: string, paths = path) {
  const value = output.replace(/\r?\n$/, "")
  return paths.resolve(base, value)
}

export function listedWorktreePath(line: string, paths = path) {
  return line.startsWith("worktree ") ? paths.resolve(line.slice("worktree ".length)) : undefined
}

export function listedWorktreePaths(output: string, paths = path) {
  const dirs = new Set<string>()
  for (const line of output.split(/\r?\n/)) {
    const dir = listedWorktreePath(line, paths)
    if (dir !== undefined) dirs.add(dir)
  }
  return dirs
}

export function isIndexLockPath(common: string, lock: string, paths = path) {
  return paths.resolve(lock) === paths.resolve(common, "index.lock")
}

const publicationMarkerPath = (dir: string) => join(resolveCommonGitDir(dir), "omo-reflection-publication")

export function publicationPending(dir: string) {
  return existsSync(publicationMarkerPath(dir))
}

export type ExclusiveIdentity = { dev: string; ino: string; birth: string }

export function fileIdentity(info: { dev: bigint; ino: bigint; birthtimeNs: bigint }): ExclusiveIdentity {
  return { dev: String(info.dev), ino: String(info.ino), birth: String(info.birthtimeNs) }
}

export function sameIdentity(info: ExclusiveIdentity, saved: ExclusiveIdentity) {
  return info.ino !== "0" && info.dev === saved.dev && info.ino === saved.ino && info.birth === saved.birth
}

/** Equal bytes alone never prove ownership. */
export function isPreparedIndex(index: string, prepared: string, exclusive?: ExclusiveIdentity | "creating") {
  const file = join(dirname(index), prepared)
  const lock = lstatSync(index + ".lock", { bigint: true })
  if (exclusive !== undefined)
    return exclusive !== "creating" && lock.isFile() && lock.nlink === 1n && sameIdentity(fileIdentity(lock), exclusive)
  const source = lstatSync(existsSync(file) ? file : index, { bigint: true })
  return (
    lock.isFile() &&
    source.isFile() &&
    lock.nlink === 2n &&
    source.nlink === 2n &&
    !!source.ino &&
    source.dev === lock.dev &&
    source.ino === lock.ino
  )
}

/** Only the save's own lock waits for its recovery. Another program's lock would keep that recovery waiting. */
export function isPublicationLock(dir: string, lock: string, sweeping = false) {
  if (!isIndexLockPath(resolveCommonGitDir(dir), lock) || !publicationPending(dir)) return false
  try {
    const marker = readFileSync(publicationMarkerPath(dir), "utf8")
    const { prepared, exclusive } = JSON.parse(marker)
    if (sweeping && exclusive) return true
    return isPreparedIndex(lock.slice(0, -".lock".length), prepared, exclusive)
  } catch {
    // A damaged record can't prove that the lock belongs to somebody else.
    return true
  }
}

export function publicationNotice(dir: string) {
  const git = resolveCommonGitDir(dir)
  const messages: string[] = []
  const read = (name: string) => {
    try {
      return readFileSync(join(git, name), "utf8").trim()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error
      return ""
    }
  }
  const pending = read("omo-reflection-publication")
  if (pending || (existsSync(join(git, "omo-unverified-index")) && existsSync(join(git, "index.lock")))) {
    if (pending) {
      try {
        const { blocked } = JSON.parse(pending)
        if (typeof blocked === "string") messages.push(blocked)
      } catch {
        messages.push("Cannot read the pending save record.")
      }
    }
    const lock = ["index", "HEAD", read("HEAD").replace("ref: ", "")]
      .map((name) => join(git, name + ".lock"))
      .find((path) => existsSync(path) && !isPublicationLock(dir, path))
    messages.push(
      lock
        ? `OmO cannot verify who owns ${lock}. If no Git command is running, remove it with /memory unlock ${lock}.`
        : "OmO will finish saving your notes at its next start. Leave index.lock in place.",
    )
  }
  const merge = read("MERGE_HEAD")
  if (merge && ((pending && !pending.includes('"owned":true')) || read("omo-interrupted-merge") === merge)) {
    messages.push(
      "Git left a merge unfinished during the save. After OmO finishes, run git merge --abort in the memory repository, then merge again.",
    )
  }
  const kept = read("omo-kept-notice")
  if (kept) messages.push(...new Set(kept.split("\n")))
  return messages.join("\n")
}

export function gitPath(cwd: string, name: string) {
  const result = spawnGitSync(["rev-parse", "--git-path", name], { cwd, env: memoryGitEnvironment(process.env) })
  if (result.status !== 0) throw new Error("Cannot resolve Git path for " + name)
  return resolveGitPath(cwd, result.stdout)
}
