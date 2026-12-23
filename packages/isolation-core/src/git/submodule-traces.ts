import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { runBaselineRead } from "./baseline-read"
import { exists, runGit } from "./command"
import { gitDirEnv, type SubmoduleState } from "./submodules"

/** What a child can leave in a submodule that neither its checkout nor its branches show. */
export interface SubmoduleTraces {
  readonly path: string
  /** Unix time in seconds. */
  readonly takenAt: number
  readonly looseCommits: readonly string[]
  readonly plainTags: readonly string[]
  readonly worktrees: readonly string[]
}

/**
 * Git writes a commit made here as a loose object. Once every fetch is kept as a pack and nothing is packed on the
 * side, a new loose commit is the child's own, whatever its date and whichever ref holds it. Only a child that packs
 * by hand hides one; then a commit date after the start still gives it away.
 */
const KEEP_APART = [
  ["fetch.unpackLimit", "1"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
] as const

/** Only for a child's copy: this writes to the configuration of its submodules. */
export async function captureSubmoduleTraces(submodules: readonly SubmoduleState[]): Promise<SubmoduleTraces[]> {
  const traces: SubmoduleTraces[] = []
  for (const { path, gitDir, state } of submodules) {
    if (gitDir === undefined || state === null) continue
    for (const setting of KEEP_APART) await runGit(["config", ...setting], { cwd: gitDir, env: gitDirEnv(gitDir) })
    traces.push({ path, takenAt: Math.floor(Date.now() / 1000), ...(await readTraces(gitDir)) })
  }
  return traces
}

export async function leftTraces(submodule: SubmoduleState, before: readonly SubmoduleTraces[]): Promise<boolean> {
  const { path, gitDir, commit } = submodule
  if (gitDir === undefined) return false
  const start = before.find((traces) => traces.path === path)
  const now = await readTraces(gitDir)
  const added = (list: "looseCommits" | "plainTags" | "worktrees") =>
    now[list].filter((entry) => start?.[list].includes(entry) !== true)
  if (added("worktrees").length > 0 || added("plainTags").length > 0) return true
  const known = ["HEAD", ...commit.split(" ")]
  if (start !== undefined) {
    const recent = ["rev-list", "--max-count=1", `--since-as-filter=${start.takenAt}`, "--tags", "--remotes"]
    if ((await read(gitDir, [...recent, "--not", ...known])) !== "") return true
  }
  const own = new Set(added("looseCommits"))
  if (own.size === 0) return false
  // What is checked out, branches, the stash and reflogs are compared elsewhere. A submodule the child checked out
  // itself has no recorded start, so commits its remote-tracking refs hold count as fetched.
  const refs = start === undefined ? ["--tags", "--not", "--remotes"] : ["--tags", "--remotes", "--not"]
  const held = await read(gitDir, ["rev-list", "--ignore-missing", ...refs, ...known])
  return held.split("\n").some((candidate) => own.has(candidate))
}

async function readTraces(gitDir: string): Promise<Omit<SubmoduleTraces, "path" | "takenAt">> {
  const format = "%(refname) %(objectname) %(objecttype) %(*objecttype)"
  const tags = (await read(gitDir, ["for-each-ref", `--format=${format}`, "refs/tags"])).split("\n")
  return {
    looseCommits: await looseCommits(gitDir),
    plainTags: tags.filter((tag) => / (blob|tree)\s*$/.test(tag)),
    worktrees: await listWorktrees(gitDir),
  }
}

async function looseCommits(gitDir: string): Promise<string[]> {
  const objects = join(gitDir, "objects")
  const names: string[] = []
  for (const prefix of await readdir(objects)) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) continue
    for (const rest of await readdir(join(objects, prefix))) if (/^[0-9a-f]+$/.test(rest)) names.push(prefix + rest)
  }
  if (names.length === 0) return []
  const types = await read(gitDir, ["cat-file", "--batch-check=%(objecttype) %(objectname)"], `${names.join("\n")}\n`)
  return types.split("\n").flatMap((line) => (line.startsWith("commit ") ? [line.slice("commit ".length)] : []))
}

/** The worktrees added to the submodule that still exist. Its own checkout is not registered as one. */
async function listWorktrees(gitDir: string): Promise<string[]> {
  const listed = (await read(gitDir, ["worktree", "list", "--porcelain", "-z"])).split("\0")
  const paths = listed.flatMap((line) => (line.startsWith("worktree ") ? [line.slice("worktree ".length)] : []))
  const present: string[] = []
  for (const path of paths.slice(1)) if (await exists(join(path, ".git"))) present.push(path)
  return present
}

async function read(gitDir: string, args: string[], input?: string): Promise<string> {
  const options = { cwd: gitDir, env: gitDirEnv(gitDir), ...(input === undefined ? {} : { input }) }
  return (await runBaselineRead(args, options)).stdout.toString()
}
