import { createHash, type Hash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, readdir, readlink } from "node:fs/promises"
import { join, posix, resolve } from "node:path"
import { runBaselineRead } from "./baseline-read"
import { exists, GitCommandError } from "./command"

export interface SubmoduleState {
  readonly path: string
  /** The commit the repository above it records in its index. */
  readonly commit: string
  /** Its git directory, also without a checkout. Absent when there is none. */
  readonly gitDir?: string
  /** Changes with the recorded commit and with all work in the submodule. Null when git or the disk refused to tell. */
  readonly state: string | null
}

/**
 * The submodules git's index names: entries with mode 160000, with the commit recorded for each. This replaces
 * `git submodule`, a shell script that starts well over a dozen processes even when there are none and hung on
 * Windows (#17710).
 */
export async function indexSubmodules(repoRoot: string): Promise<Map<string, string>> {
  const index = (await runBaselineRead(["ls-files", "--stage", "-z"], { cwd: repoRoot })).stdout.toString()
  const commits = new Map<string, string>()
  for (const entry of index.split("\0")) {
    if (!entry.startsWith("160000 ")) continue
    const tab = entry.indexOf("\t")
    const path = entry.slice(tab + 1)
    // An unresolved conflict lists one path at several stages.
    commits.set(path, [commits.get(path), entry.slice(7, tab - 2)].filter(Boolean).join(" "))
  }
  return commits
}

/** The name `.gitmodules` gives each path. A name has one path: the last line counts, as it does for git. */
async function submoduleNames(repoRoot: string): Promise<Map<string, string>> {
  const config = await runBaselineRead(
    ["config", "--file", ".gitmodules", "-z", "--get-regexp", "^submodule\\..*\\.path$"],
    { cwd: repoRoot, allowedExitCodes: [0, 1] },
  )
  const entries = config.stdout.toString().split("\0").filter(Boolean)
  const paths = new Map(
    entries.map((entry) => {
      const end = entry.indexOf("\n")
      return [entry.slice("submodule.".length, end - ".path".length), entry.slice(end + 1)]
    }),
  )
  return new Map([...paths].map(([name, path]) => [path, name]))
}

/** An index entry that `.gitmodules` does not map is refused, as `git submodule` does. */
export async function submodulePaths(repoRoot: string): Promise<Set<string>> {
  const paths = new Set((await indexSubmodules(repoRoot)).keys())
  if (paths.size === 0) return paths
  const mapped = await submoduleNames(repoRoot)
  for (const path of paths) {
    if (!mapped.has(path))
      throw new Error(`cannot isolate ${repoRoot}: no submodule mapping found in .gitmodules for path '${path}'`)
  }
  return paths
}

/** Every submodule below `root`, including those inside submodules and inside the given nested repositories. */
export async function captureSubmoduleStates(root: string, nested: readonly string[]): Promise<SubmoduleState[]> {
  const states: SubmoduleState[] = []
  const visit = async (repo: string): Promise<void> => {
    for (const [name, commit] of await indexSubmodules(join(root, repo))) {
      const path = posix.join(repo, name)
      const dir = join(root, path)
      try {
        const checkedOut = await exists(join(dir, ".git"))
        const gitDir = await submoduleGitDir(join(root, repo), name, checkedOut)
        const state = checkedOut ? await submoduleState(dir, commit) : await absentState(dir, gitDir, commit)
        states.push({ path, commit, ...(gitDir === undefined ? {} : { gitDir }), state })
        if (checkedOut) await visit(path)
      } catch (error) {
        // One damaged submodule must not cost the child the rest of its work.
        if (!isUnreadable(error)) throw error
        states.push({ path, commit, state: null })
      }
    }
  }
  for (const repo of ["", ...nested]) await visit(repo)
  return states
}

/** State by path of repositories no patch carries. Null when git or the disk refused to tell. */
export type UncarriedRepos = Readonly<Record<string, string | null>>

/**
 * Repositories git lists as one untracked directory: those the child made, and those that lay inside a nested repository
 * or a submodule before it ran. The ones in node_modules are left out, as they are when a baseline is taken.
 */
export async function captureUncarriedRepos(root: string, nested: readonly string[]): Promise<UncarriedRepos> {
  const repos: Record<string, string | null> = {}
  for (const repo of ["", ...nested]) {
    const args = ["ls-files", "--others", "--exclude-standard", "-z"]
    const listed = (await runBaselineRead(args, { cwd: join(root, repo) })).stdout.toString()
    for (const entry of listed.split("\0")) {
      const path = posix.join(repo, entry.replace(/\/$/, ""))
      if (!entry.endsWith("/") || nested.includes(path) || path.split("/").includes("node_modules")) continue
      try {
        repos[path] = await submoduleState(join(root, path), "")
      } catch (error) {
        if (!isUnreadable(error)) throw error
        repos[path] = null
      }
    }
  }
  return repos
}

export function changedRepos(before: UncarriedRepos = {}, after: UncarriedRepos): string[] {
  const same = (path: string) => typeof before[path] === "string" && before[path] === after[path]
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => !same(path)).sort()
}

/** Submodules that differ from `before`. Without a recorded state every submodule counts, so none is passed over. */
export function changedSubmodules(before: readonly SubmoduleState[], after: readonly SubmoduleState[]): string[] {
  const from = new Map(before.map(({ path, state }) => [path, state]))
  const to = new Map(after.map(({ path, state }) => [path, state]))
  const inBoth = [...from.keys()].filter((path) => to.has(path))
  const changed = (path: string): boolean => {
    const old = from.get(path)
    const now = to.get(path)
    if (from.has(path) && to.has(path)) return old === null || now === null || old !== now
    // Checking a submodule out, or removing that checkout, also shows or hides the untouched ones inside it.
    const untouched = (old ?? now)?.startsWith(UNTOUCHED) === true
    return !(untouched && inBoth.some((outer) => path.startsWith(`${outer}/`)))
  }
  return [...new Set([...from.keys(), ...to.keys()])].filter(changed).sort()
}

/** The recorded commit and nothing else, whether it is checked out or the folder is still empty. */
const UNTOUCHED = "untouched "

async function submoduleState(dir: string, commit: string): Promise<string> {
  const { head, entries } = await readStatus(dir)
  const parked = (await parkedCommits(dir, commit.split(" ").filter(Boolean))).join("\n")
  const hidden = await hiddenFiles(dir)
  if (head === commit && entries.length === 0 && parked === "" && hidden === "") return `${UNTOUCHED}${commit}`
  const hash = createHash("sha256").update(`${commit}\0${head}\0${parked}\0${hidden}\0`)
  for (const { entry, path } of entries) {
    hash.update(`${entry}\0`)
    await hashPath(hash, join(dir, path))
  }
  return hash.digest("hex")
}

async function submoduleGitDir(repoRoot: string, name: string, checkedOut: boolean): Promise<string | undefined> {
  const args = checkedOut
    ? ["rev-parse", "--absolute-git-dir"]
    : ["rev-parse", "--git-path", `modules/${(await submoduleNames(repoRoot)).get(name) ?? name}`]
  const { stdout } = await runBaselineRead(args, { cwd: checkedOut ? join(repoRoot, name) : repoRoot })
  const gitDir = resolve(repoRoot, stdout.toString().replace(/\r?\n$/, ""))
  return (await exists(join(gitDir, "HEAD"))) ? gitDir : undefined
}

/** A submodule without a checkout: files put there by hand, and commits left behind in its git directory. */
async function absentState(dir: string, gitDir: string | undefined, commit: string): Promise<string> {
  if (!(await exists(dir))) return "the folder is missing"
  const parked = gitDir === undefined ? [] : await parkedCommits(gitDir, commit.split(" "), true)
  if (parked.length === 0 && (await readdir(dir)).length === 0) return `${UNTOUCHED}${commit}`
  const hash = createHash("sha256").update(`${commit}\0${parked.join("\n")}\0`)
  await hashPath(hash, dir)
  return hash.digest("hex")
}

/** The content of files git was told not to look at (`assume-unchanged`, `skip-worktree`), or "" without any. */
export async function hiddenFiles(dir: string): Promise<string> {
  const listed = (await runBaselineRead(["ls-files", "-v", "-z"], { cwd: dir })).stdout.toString().split("\0")
  const paths = listed.filter((entry) => /^[a-zS] /.test(entry)).map((entry) => entry.slice(2))
  const hash = createHash("sha256")
  let found = false
  for (const path of paths) {
    // A sparse checkout marks the files it leaves out in the same way.
    if (!(await exists(join(dir, path)))) continue
    found = true
    hash.update(`${path}\0`)
    await hashPath(hash, join(dir, path))
  }
  return found ? hash.digest("hex") : ""
}

/** Commits on any branch, in the stash or only in a reflog that neither a remote nor one of the `known` commits has. */
export async function parkedCommits(dir: string, known: readonly string[], isGitDir = false): Promise<string[]> {
  const local = ["--exclude=refs/remotes/*", "--exclude=refs/tags/*", "--all", "--reflog"]
  const args = ["rev-list", "--ignore-missing", ...local, "--not", "--remotes", ...known]
  const env = isGitDir ? gitDirEnv(dir) : undefined
  const lines = async (command: string[]) =>
    (await runBaselineRead(command, { cwd: dir, env })).stdout.toString().split("\n").filter(Boolean)
  const parked = await lines(args)
  if (parked.length === 0) return parked
  const amended = replacedByAmend(await lines(["reflog", "show", "--format=%H %gs", "HEAD"]))
  const held = new Set(await lines(["rev-list", ...local.filter((arg) => arg !== "--reflog")]))
  return parked.filter((commit) => held.has(commit) || !amended.has(commit))
}

/** `git commit --amend` leaves the commit it replaced in the reflog. That is no work left behind. */
function replacedByAmend(reflog: readonly string[]): Set<string> {
  // Newest first: the entry after an amend is the commit it replaced.
  return new Set(
    reflog.flatMap((entry, i) =>
      /^\S+ commit \(amend\):/.test(entry) ? [reflog[i + 1]?.slice(0, entry.indexOf(" ")) ?? ""] : [],
    ),
  )
}

/** For git in a git directory: the work tree it is configured with may be gone, and git refuses to start then. */
export const gitDirEnv = (gitDir: string) => ({ GIT_DIR: gitDir, GIT_WORK_TREE: gitDir })

/** Git or the file system refused; anything else is a defect of ours. */
export function isUnreadable(error: unknown): boolean {
  return error instanceof GitCommandError || (error instanceof Error && "code" in error && "syscall" in error)
}

/** Fields before the path in one `git status --porcelain=v2` entry, by its first character. */
const STATUS_FIELDS: Readonly<Record<string, number>> = { "1": 8, u: 10, "?": 1 }

async function readStatus(dir: string): Promise<{ head: string; entries: { entry: string; path: string }[] }> {
  const status = await runBaselineRead(
    ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--no-renames", "--ignore-submodules=all", "-z"],
    { cwd: dir },
  )
  const lines = status.stdout.toString().split("\0")
  const head = lines.find((line) => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length) ?? ""
  const entries = lines.flatMap((entry) => {
    const fields = STATUS_FIELDS[entry.charAt(0)]
    return fields === undefined ? [] : [{ entry, path: entry.split(" ").slice(fields).join(" ") }]
  })
  return { head, entries }
}

async function hashPath(hash: Hash, path: string): Promise<void> {
  if (!(await exists(path))) return
  const info = await lstat(path)
  if (info.isSymbolicLink()) hash.update(await readlink(path))
  else if (info.isDirectory()) {
    // A repository inside: its commits and stashes are work as well, with or without a changed file.
    if (await exists(join(path, ".git"))) hash.update(await submoduleState(path, ""))
    for (const name of (await readdir(path)).sort()) {
      if (name === ".git") continue
      hash.update(`${name}\0`)
      await hashPath(hash, join(path, name))
    }
  } else if (info.isFile()) {
    hash.update(`${info.size}\0`)
    for await (const chunk of createReadStream(path)) hash.update(chunk)
  }
}
