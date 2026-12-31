import { isAgreementFile } from "../memfs/agreement-paths"
import { parseCatFileBatch } from "../git/repo-tree"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { bodyLines } from "./completion-note-text"
import { findLostLines, markdownTree } from "./completion-lost-lines"
import type { ReflectionWorktree } from "./worktree"
import type { ValidatedReflectionTip } from "./worktree-integration"
import { isAncestor } from "./worktree-integration-git"

type Git = Parameters<typeof findLostLines>[0]
type Dream = NonNullable<ValidatedReflectionTip["dream"]>
const RAW = ["--raw", "--no-renames", "--no-abbrev", "-z"]

/** Include intermediate changes, even when a later commit undoes one or a repair hides it. */
async function edits(git: Git, base: string, tip: string, omitted?: ReadonlySet<string>) {
  const { stdout } = await git([...STABLE_LOG_OUTPUT, "log", "-m", "--format=", ...RAW, `${base}..${tip}`, "--"])
  const fields = stdout.split("\0")
  const paths = new Set<string>()
  const notes = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const path = fields[index + 1] ?? ""
    if (isAgreementFile(path) || omitted?.has(path)) continue
    paths.add(path)
    if (!path.endsWith(".md")) continue
    const [from, to, old, next] = (fields[index] ?? "").slice(1).split(" ")
    notes.push({ path, old: from?.startsWith("100") ? old : undefined, next: to?.startsWith("100") ? next : undefined })
  }
  return { paths, notes }
}

/** Compare changes per file. Counting occurrences catches opposite duplicate removals,
 * while a shared, untouched heading does not make otherwise independent edits conflict. */
async function changedLines(git: Git, notes: Awaited<ReturnType<typeof edits>>["notes"]) {
  const ids = new Set(notes.flatMap(({ old, next }) => [old, next]).filter(Boolean))
  const changed = { removed: new Set<string>(), added: new Set<string>() }
  if (!ids.size) return changed
  const batch = await git(["cat-file", "--batch"], [...ids].join("\n") + "\n")
  const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
  for (const { path, old, next } of notes) {
    if (old === next) continue
    const counts = new Map<string, number>()
    for (const oid of [old, next]) {
      if (!oid) continue
      const content = blobs.get(oid)
      if (content === undefined) throw new Error(`Cannot read memory blob ${oid}`)
      for (const line of (FRONTMATTER_RE.exec(content)?.[2] ?? content).split(/\r?\n/)) {
        counts.set(line, (counts.get(line) ?? 0) + (oid === old ? -1 : 1))
      }
    }
    // Diff first so a change of list marker or case still counts as touching the line.
    for (const [line, count] of counts) {
      if (!count) continue
      for (const key of bodyLines(path, line)) (count < 0 ? changed.removed : changed.added).add(key)
    }
  }
  return changed
}

/** Called with the parent writer lock held. Preview the merge without changing either index or worktree. */
export async function isStaleDream(
  tree: ReflectionWorktree,
  tip: string,
  dream: Dream | undefined,
  head: string,
  merged: string,
  wouldBreakLinks: (head: string, merged: string, writerPaths: ReadonlySet<string>) => Promise<boolean>,
): Promise<boolean> {
  const { exec, baseSha: base } = tree
  const dir = tree.parent.dir
  const git: Git = async (argv, stdin) => {
    const result = await exec.run(argv, { cwd: dir, timeoutMs: 30_000, stdin })
    if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${argv[0]} failed`)
    return result
  }
  if (head === base) return false
  if (!(await isAncestor(exec, dir, base, head))) return true

  const writer = await edits(git, base, head)
  const proposal = await edits(git, base, tip)
  const original = dream?.proposalTipSha
  if (original && original !== tip) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(original) || !(await isAncestor(exec, dir, base, original))) return true
    // Keep intermediate ordinary edits visible, even if the ledger screen
    // had to build a new tree without the refused paths.
    const before = await edits(git, base, original, dream?.omittedPaths)
    for (const path of before.paths) proposal.paths.add(path)
    for (const note of before.notes) proposal.notes.push(note)
  }
  // Empty notes can be restored before the first commit. Older checkpoints can also
  // lack the proposal SHA. Treat the whole original note as removed in those cases.
  const missing = new Set(
    (dream?.restoredPaths ?? []).filter((path) => !isAgreementFile(path) && !proposal.paths.has(path)),
  )
  if (missing.size) {
    const baseFiles = await markdownTree(git, base)
    for (const path of missing) {
      if (path.includes("***")) return true // Redaction makes an exact path comparison impossible.
      proposal.paths.add(path)
      proposal.notes.push({ path, old: baseFiles.get(path), next: undefined })
    }
  }
  if (dream) for (const path of writer.paths) if (proposal.paths.has(path)) return true
  const touched = await changedLines(git, writer.notes)
  const planned = await changedLines(git, proposal.notes)
  for (const line of planned.removed) if (touched.removed.has(line) || touched.added.has(line)) return true
  for (const line of planned.added) if (touched.removed.has(line)) return true

  if (!dream) return false
  // Identical path, mode and blob deltas preserve all per-file checks. Re-run the
  // checks that depend on other files against the exact tree that would land.
  const delta = async (from: string, to: string) => (await git(["diff", ...RAW, from, to, "--"])).stdout
  if ((await delta(base, tip)) !== (await delta(head, merged))) return true
  if ((await findLostLines(git, head, merged, dream.restoredPaths.length > 0)).size) return true
  return wouldBreakLinks(head, merged, writer.paths)
}
