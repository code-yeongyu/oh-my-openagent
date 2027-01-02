import { join } from "node:path"
import { mkdtemp, rm, writeFile } from "../fs/resilient"
import type { GitExecResult } from "../git"
import { describeFrontmatterViolation } from "../memfs/frontmatter-validation"
import type { ReflectionWorktree } from "./worktree"
import { gitOrThrow, retryOnIndexLock, runGit, type IndexLockRetry } from "./worktree-integration-git"

// A facts extraction or a memory save can add lines to a note while a run works on it (omo #12075). Git reports a
// conflict as soon as both changes touch, even when one side only added lines and nothing has to be given up.

/** The three blob ids of an unmerged regular file; a side that deleted it, or is a symlink, has none. */
type Stages = { base?: string; parent?: string; run?: string }

const STAGE_SIDES = { "1": "base", "2": "parent", "3": "run" } as const
const UNMERGED_ENTRY = /^(\d+) ([0-9a-f]+) ([123])\t([\s\S]+)$/

export async function listUnmerged(worktree: ReflectionWorktree): Promise<Map<string, Stages>> {
  const listed = await runGit(worktree.exec, worktree.parent.dir, ["ls-files", "--unmerged", "-z"])
  const unmerged = new Map<string, Stages>()
  for (const entry of listed.stdout.split("\0")) {
    const [, mode, blob, stage, path] = UNMERGED_ENTRY.exec(entry) ?? []
    if (path === undefined) continue
    const stages = unmerged.get(path) ?? {}
    if (mode?.startsWith("100")) stages[STAGE_SIDES[stage as keyof typeof STAGE_SIDES]] = blob
    unmerged.set(path, stages)
  }
  return unmerged
}

/** Writes every unmerged note and returns git's answer to staging them, or null without writing when one does not resolve. */
export async function stageInsertions(
  worktree: ReflectionWorktree,
  unmerged: ReadonlyMap<string, Stages>,
  retry: IndexLockRetry,
): Promise<GitExecResult | null> {
  const { exec } = worktree
  const dir = worktree.parent.dir
  const resolved = new Map<string, string>()
  const scratch = await mkdtemp(join(dir, ".git", "omo-reflection-merge-"))
  try {
    for (const [path, { base, parent, run }] of unmerged) {
      if (base === undefined || parent === undefined || run === undefined) return null
      const content = await mergeInsertions(worktree, scratch, [parent, base, run])
      if (content === null || describeFrontmatterViolation(content) !== null) return null
      resolved.set(path, content)
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  for (const [path, content] of resolved) await writeFile(join(dir, path), content)
  return retryOnIndexLock(retry, () => runGit(exec, dir, ["add", "--", ...resolved.keys()]))
}

async function mergeInsertions(
  worktree: ReflectionWorktree,
  scratch: string,
  blobs: readonly [parent: string, base: string, run: string],
): Promise<string | null> {
  const { exec } = worktree
  const contents: string[] = []
  const files: string[] = []
  for (const [index, blob] of blobs.entries()) {
    const content = (await gitOrThrow(exec, worktree.parent.dir, ["cat-file", "blob", blob])).stdout
    // The exec decodes as UTF-8; a note in another encoding would be written back damaged.
    if (content.includes("\uFFFD")) return null
    const file = join(scratch, String(index))
    await writeFile(file, content)
    contents.push(content)
    files.push(file)
  }
  // Notes can hold conflict markers of their own, so this merge uses markers longer than any run in them.
  let size = 32
  while (contents.some((content) => holdsMarker(content, size))) size *= 2
  const merged = await runGit(exec, scratch, ["merge-file", "-p", "--diff3", `--marker-size=${size}`, ...files])
  // The exit code counts the conflicts (at most 127); a higher one is an error, such as a binary file.
  return merged.code > 127 ? null : keepInsertions(merged.stdout, size)
}

function keepInsertions(merged: string, size: number): string | null {
  const hunk = new RegExp(
    `^<{${size}}[^\\n]*\\n([\\s\\S]*?)^\\|{${size}}[^\\n]*\\n([\\s\\S]*?)^={${size}}[^\\n]*\\n([\\s\\S]*?)^>{${size}}[^\\n]*\\n`,
    "gm",
  )
  let resolvable = true
  const content = merged.replace(hunk, (_match, parent: string, base: string, run: string) => {
    const kept = resolveHunk(parent, base, run)
    if (kept === null) resolvable = false
    return kept ?? ""
  })
  // No note held a marker of this size, so one that is still here is a conflict the pattern did not match.
  return resolvable && !holdsMarker(content, size) ? content : null
}

function holdsMarker(content: string, size: number): boolean {
  return ["<", "|", "=", ">"].some((mark) => content.includes(mark.repeat(size)))
}

/** When one side kept the base lines and only added around them, the other side's version takes their place. */
function resolveHunk(parent: string, base: string, run: string): string | null {
  if (base === "") return parent + run
  const parentAdded = linesAround(parent, base)
  if (parentAdded !== null) return parentAdded.before + run + parentAdded.after
  const runAdded = linesAround(run, base)
  return runAdded === null ? null : runAdded.before + parent + runAdded.after
}

function linesAround(side: string, base: string): { before: string; after: string } | null {
  const at = `\n${side}`.indexOf(`\n${base}`)
  return at === -1 ? null : { before: side.slice(0, at), after: side.slice(at + base.length) }
}
