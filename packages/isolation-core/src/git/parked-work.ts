import { runBaselineRead } from "./baseline-read"
import type { GitOptions } from "./command"

/** Where git keeps work besides the checkout, read from the child's own copy before it runs. */
export interface ParkedState {
  /** Commit by branch name. */
  readonly branches: Readonly<Record<string, string>>
  readonly stashes: readonly string[]
  /** How many moves of HEAD git had recorded. */
  readonly headMoves: number
}

export async function readParkedState(dir: string): Promise<ParkedState> {
  const format = "--format=%(objectname) %(refname)"
  const refs = await lines(dir, ["for-each-ref", format, "refs/heads", "refs/stash"])
  const branches: Record<string, string> = {}
  const stashes: string[] = []
  for (const ref of refs) {
    const [commit = "", name = ""] = ref.split(/ (.*)/, 2)
    if (name === "refs/stash") stashes.push(commit)
    else branches[name.slice("refs/heads/".length)] = commit
  }
  // A stash that came without its log is only the one above.
  if (stashes.length > 0) stashes.push(...(await lines(dir, ["reflog", "show", "--format=%H", "refs/stash"])).slice(1))
  return { branches, stashes, headMoves: (await headMoves(dir)).length }
}

/**
 * Names what the child left in a stash, on a branch, or in a commit it checked something else out from, when what is
 * checked out does not contain it. Unlike `parkedCommits`, it leaves out commits the child replaced or reset away, and
 * reads no whole reflog's history: that takes half a minute in a large project.
 */
export async function parkedWork(dir: string, before: ParkedState): Promise<string[]> {
  const now = await readParkedState(dir)
  const moves = await headMoves(dir)
  const left = moves
    .slice(0, moves.length - before.headMoves)
    .flatMap(({ reason }, i) => (reason.startsWith("checkout: ") ? [moves[i + 1]?.commit ?? ""] : []))
  const [head] = await lines(dir, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowedExitCodes: [0, 1] })
  const known = [...Object.values(before.branches), ...before.stashes]
  const found: string[] = []
  const check = async (commit: string, name: string): Promise<void> => {
    if (commit === "" || known.includes(commit)) return
    const input = [head, ...known].map((id) => (id === undefined ? "" : `^${id}\n`)).join("")
    const search = ["rev-list", "--ignore-missing", commit, "--stdin", "--not", "--remotes"]
    const outside = await lines(dir, search, { input })
    if (outside.length === 0) return
    if (head !== undefined) {
      // A cherry-picked commit is in the result under another id.
      const picked = ["rev-list", "--cherry-pick", "--right-only", `${head}...${commit}`]
      const unlike = new Set(await lines(dir, picked))
      if (!outside.some((id) => unlike.has(id))) return
    }
    known.push(commit)
    found.push(name)
  }
  for (const [name, commit] of Object.entries(now.branches)) await check(commit, `branch ${name}`)
  for (const [i, commit] of now.stashes.entries()) await check(commit, `stash@{${i}}`)
  for (const commit of left) await check(commit, `commit ${commit.slice(0, 10)}`)
  return found
}

/** Newest first. */
async function headMoves(dir: string): Promise<{ commit: string; reason: string }[]> {
  // Git fails here as long as the branch has no commit.
  const log = await lines(dir, ["reflog", "show", "--format=%H %gs", "HEAD"], { allowedExitCodes: [0, 128] })
  return log.map((entry) => ({
    commit: entry.slice(0, entry.indexOf(" ")),
    reason: entry.slice(entry.indexOf(" ") + 1),
  }))
}

async function lines(dir: string, args: string[], options: Omit<GitOptions, "cwd"> = {}): Promise<string[]> {
  const { stdout } = await runBaselineRead(args, { cwd: dir, ...options })
  return stdout.toString().split("\n").filter(Boolean)
}
