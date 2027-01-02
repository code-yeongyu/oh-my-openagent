import { dirname, join } from "node:path"
import { mkdtemp, rm, writeFile } from "../fs/resilient"
import { privateTree } from "../git/private-index"
import { describeFrontmatterViolation } from "../memfs/frontmatter-validation"
import type { ReflectionWorktree } from "./worktree"
import { gitOrThrow, runGit } from "./worktree-integration-git"

// A facts extraction or a memory save can add lines to a note while a run works on it (omo #12075). Git reports a
// conflict as soon as both changes touch, even when one side only added lines and nothing has to be given up.

type Side = { readonly mode: string; readonly blob: string }
/** The sides of an unmerged note by git's stage number: 1 the base, 2 the parent, 3 the run. */
type Stages = Map<string, Side>

const UNMERGED_ENTRY = /^(\d+) ([0-9a-f]+) ([123])\t([\s\S]+)$/

/** The merged tree when every conflict resolves, else the notes in conflict (none when git can't list them). */
export async function mergeAroundInsertions(
  tree: ReflectionWorktree,
  head: string,
  tip: string,
): Promise<{ readonly merged: string } | { readonly conflicts: readonly string[] }> {
  const { exec } = tree
  const dir = tree.parent.dir
  const result = await runGit(exec, dir, ["merge-tree", "--write-tree", "-z", "--messages", head, tip])
  if (result.code !== 1) return { conflicts: [] }
  const { partial, unmerged, onlyContent } = parseMergeTree(result.stdout)
  const conflicts = [...unmerged.keys()]
  if (!onlyContent || conflicts.length === 0) return { conflicts }

  const gitDir = dirname(tree.commonConfigPath)
  const resolved: { readonly path: string; readonly mode: string; readonly content: string }[] = []
  const scratch = await mkdtemp(join(gitDir, "omo-reflection-merge-"))
  try {
    for (const [path, stages] of unmerged) {
      const [base, parent, run] = [stages.get("1"), stages.get("2"), stages.get("3")]
      if (!base?.mode.startsWith("100") || parent?.mode !== base.mode || run?.mode !== base.mode) return { conflicts }
      const content = await mergeInsertions(tree, scratch, [parent.blob, base.blob, run.blob])
      if (content === null || describeFrontmatterViolation(content) !== null) return { conflicts }
      resolved.push({ path, mode: base.mode, content })
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }

  const git = async (argv: readonly string[], options?: { stdin?: string; indexFile?: string }) => {
    const done = await exec.run(argv, { cwd: dir, timeoutMs: 30_000, ...options })
    if (done.code !== 0) throw new Error(done.stderr.trim() || `git ${argv[0]} failed`)
    return done.stdout.trim()
  }
  const merged = await privateTree(gitDir, git, partial, async (index, writeTree) => {
    for (const { path, mode, content } of resolved) {
      const blob = await index(["hash-object", "-w", "--stdin"], { stdin: content })
      await index(["update-index", "-z", "--index-info"], { stdin: `${mode} ${blob}\t${path}\0` })
    }
    return writeTree()
  })
  return { merged }
}

/** `git merge-tree -z`: the tree, the unmerged entries, an empty field, then `<count> <paths> <type> <text>` messages. */
function parseMergeTree(output: string): { partial: string; unmerged: Map<string, Stages>; onlyContent: boolean } {
  const fields = output.split("\0")
  const partial = fields[0] ?? ""
  const unmerged = new Map<string, Stages>()
  let at = 1
  for (; fields[at]; at += 1) {
    const [, mode, blob, stage, path] = UNMERGED_ENTRY.exec(fields[at] ?? "") ?? []
    if (mode === undefined || blob === undefined || stage === undefined || path === undefined) break
    unmerged.set(path, (unmerged.get(path) ?? new Map<string, Side>()).set(stage, { mode, blob }))
  }
  // A conflict about names, such as a renamed folder, can come without an unmerged entry of its own.
  let onlyContent = fields[at] === ""
  for (at += 1; fields[at];) {
    const type = fields[at + Number(fields[at]) + 1]
    if (type === undefined || (type.startsWith("CONFLICT") && type !== "CONFLICT (contents)")) onlyContent = false
    at += Number(fields[at]) + 3
  }
  return { partial, unmerged, onlyContent }
}

async function mergeInsertions(
  tree: ReflectionWorktree,
  scratch: string,
  blobs: readonly [parent: string, base: string, run: string],
): Promise<string | null> {
  const { exec } = tree
  const contents: string[] = []
  const files: string[] = []
  for (const [index, blob] of blobs.entries()) {
    const content = (await gitOrThrow(exec, tree.parent.dir, ["cat-file", "blob", blob])).stdout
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
