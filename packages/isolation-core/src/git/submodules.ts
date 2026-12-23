import { createHash, type Hash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, readdir, readlink } from "node:fs/promises"
import { join, posix } from "node:path"
import { runBaselineRead } from "./baseline-read"
import { exists } from "./command"

export interface SubmoduleState {
  readonly path: string
  /** Changes with the recorded commit, the checked-out commit and every file that differs from it. */
  readonly state: string
}

/**
 * The submodules git's index names: entries with mode 160000, with the commit recorded for each. This replaces
 * `git submodule`, a shell script that starts well over a dozen processes even when there are none and hung on
 * Windows (#17710).
 */
async function indexSubmodules(repoRoot: string): Promise<Map<string, string>> {
  const index = (await runBaselineRead(["ls-files", "--stage", "-z"], { cwd: repoRoot })).stdout.toString()
  const commits = new Map<string, string>()
  for (const entry of index.split("\0")) {
    if (!entry.startsWith("160000 ")) continue
    const tab = entry.indexOf("\t")
    const path = entry.slice(tab + 1)
    // An unresolved conflict lists one path at several stages.
    commits.set(path, `${commits.get(path) ?? ""}${entry.slice(0, tab)};`)
  }
  return commits
}

/** An index entry that `.gitmodules` does not map is refused, as `git submodule` does. */
export async function submodulePaths(repoRoot: string): Promise<Set<string>> {
  const paths = new Set((await indexSubmodules(repoRoot)).keys())
  if (paths.size === 0) return paths
  const config = await runBaselineRead(
    ["config", "--file", ".gitmodules", "-z", "--get-regexp", "^submodule\\..*\\.path$"],
    { cwd: repoRoot, allowedExitCodes: [0, 1] },
  )
  const mapped = new Set(
    config.stdout
      .toString()
      .split("\0")
      .map((entry) => entry.slice(entry.indexOf("\n") + 1)),
  )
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
      const hash = createHash("sha256").update(commit)
      if (await exists(join(dir, ".git"))) {
        await hashChanges(hash, dir)
        await visit(path)
      } else {
        // Not checked out here: whatever lies in the folder was put there by hand.
        await hashPath(hash, dir)
      }
      states.push({ path, state: hash.digest("hex") })
    }
  }
  for (const repo of ["", ...nested]) await visit(repo)
  return states
}

/** Submodules that differ from `before`. Without a recorded state every submodule counts, so none is passed over. */
export function changedSubmodules(before: readonly SubmoduleState[], after: readonly SubmoduleState[]): string[] {
  const states = new Map(before.map(({ path, state }) => [path, state]))
  const changed = after.filter(({ path, state }) => states.get(path) !== state).map(({ path }) => path)
  const present = new Set(after.map(({ path }) => path))
  return [...changed, ...before.filter(({ path }) => !present.has(path)).map(({ path }) => path)].sort()
}

/** Fields before the path in one `git status --porcelain=v2` entry, by its first character. */
const STATUS_FIELDS: Readonly<Record<string, number>> = { "1": 8, u: 10, "?": 1 }

async function hashChanges(hash: Hash, dir: string): Promise<void> {
  const status = await runBaselineRead(
    ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--no-renames", "--ignore-submodules=all", "-z"],
    { cwd: dir },
  )
  for (const entry of status.stdout.toString().split("\0")) {
    if (entry.startsWith("# branch.oid ")) hash.update(`${entry}\0`)
    const fields = STATUS_FIELDS[entry.charAt(0)]
    if (fields === undefined) continue
    hash.update(`${entry}\0`)
    await hashPath(hash, join(dir, entry.split(" ").slice(fields).join(" ")))
  }
}

async function hashPath(hash: Hash, path: string): Promise<void> {
  if (!(await exists(path))) return
  const info = await lstat(path)
  if (info.isSymbolicLink()) hash.update(await readlink(path))
  else if (info.isDirectory()) {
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
