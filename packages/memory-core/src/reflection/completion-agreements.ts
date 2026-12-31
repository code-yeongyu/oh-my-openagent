import { dirname } from "node:path"
import { parseLog } from "../agreements/ops"
import { AGREEMENTS_LOG_PATH } from "../agreements/types"
import { privateTree, type TreeGit } from "../git/private-index"
import { parseCatFileBatch } from "../git/repo-tree"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import { isAgreementFile } from "../memfs/agreement-paths"
import { dreamGit, readEntries, replaceEntries } from "./completion-dream-index"
import { literalPathspecRunner, renameSources } from "./completion-repair"
import type { CompletionValidationOptions } from "./completion-validation"
import type { ReflectionWorktree } from "./worktree"

async function operations(run: TreeGit, ...trees: Map<string, string>[]) {
  const lines = new Set<string>()
  for (const entry of new Set(trees.map((entries) => entries.get(AGREEMENTS_LOG_PATH)))) {
    if (!entry?.startsWith("100")) continue
    const text = await run(["cat-file", "blob", entry.slice(entry.indexOf(" ") + 1)])
    for (const row of text.split(/\r?\n/)) if (parseLog(row).ops.length) lines.add(row)
  }
  return lines
}

// A reflection can publish intermediate commits. Inspect even versions since replaced,
// but only remove a file from the proposed tree if its final version still leaks a row.
async function inspectHistory(tree: ReflectionWorktree, run: TreeGit, base: string, tip: string, rows: Set<string>) {
  const fields = (
    await run([
      ...STABLE_LOG_OUTPUT,
      "log",
      "-m",
      "--format=",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "-z",
      base + ".." + tip,
      "--",
    ])
  ).split("\0")
  let touched = false
  const ids = new Set<string>()
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (isAgreementFile(fields[i + 1] ?? "")) touched = true
    else if (rows.size) {
      const [, mode, , oid] = (fields[i] ?? "").split(" ")
      if (oid && (mode?.startsWith("100") || mode === "120000")) ids.add(oid)
    }
  }
  const copies = new Set<string>()
  if (ids.size) {
    const batch = await tree.exec.run(["cat-file", "--batch"], {
      cwd: tree.dir,
      timeoutMs: 30000,
      stdin: [...ids].join("\n") + "\n",
    })
    if (batch.code) throw new Error(batch.stderr.trim())
    const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
    for (const id of ids) {
      const text = blobs.get(id)
      if (text === undefined) throw new Error("Missing child blob")
      if (text.split(/\r?\n/).some((row) => rows.has(row))) copies.add(id)
    }
  }
  return { touched, copies }
}

// Recheck under the writer lock. A command may have added a matching operation
// between validation and the merge, even when the two notes do not conflict.
export async function containsParentOperation(tree: ReflectionWorktree, head: string, tip: string) {
  const run = dreamGit(tree)
  const rows = await operations(run, await readEntries(run, head))
  return rows.size > 0 && (await inspectHistory(tree, run, tree.baseSha, tip, rows)).copies.size > 0
}

// Start at the launch tree. Omitting both ledger paths leaves them entirely to
// the current parent at merge time, including when a file became a directory.
export async function screenAgreements(
  tree: ReflectionWorktree,
  run: TreeGit,
  base: string,
  tip: string,
  changed: string[],
  options: CompletionValidationOptions,
) {
  const head = await tree.parent.head()
  if (!head) throw new Error("Missing memory HEAD")
  const before = await readEntries(run, base)
  const rows = await operations(run, before, head === base ? before : await readEntries(run, head))
  const { touched, copies } = await inspectHistory(tree, run, base, tip, rows)
  if (
    !touched &&
    !copies.size &&
    !options.restoredPaths?.some(isAgreementFile) &&
    !(
      options.child &&
      (await run(["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD", "--"]))
        .split("\0")
        .some(isAgreementFile)
    )
  )
    return { before, proposal: tip, omitted: undefined }

  await options.onAgreementRefusal?.(tip)
  const after = await readEntries(run, tip)
  const omitted = new Set(
    changed.filter(
      (path) =>
        isAgreementFile(path) ||
        copies.has(after.get(path)?.split(" ")[1] ?? "") ||
        (path.endsWith(".md") && !after.has(path)),
    ),
  )
  for (const [to, from] of await renameSources(literalPathspecRunner(tree.exec, tree.dir), base, tip)) {
    if (isAgreementFile(from) || isAgreementFile(to)) {
      omitted.add(from)
      omitted.add(to)
    }
  }
  // A restored blob cannot also be a directory. Drop conflicting ancestors
  // and descendants, including when a directory became a file.
  const parents = (path: string) => {
    const dirs: string[] = []
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) dirs.push(path.slice(0, i))
    return dirs
  }
  const protectedDirs = new Set([...omitted].flatMap(parents))
  const patch = new Map<string, string | undefined>()
  for (const path of changed) {
    if (omitted.has(path)) continue
    if (protectedDirs.has(path) || parents(path).some((dir) => omitted.has(dir))) {
      omitted.add(path)
      continue
    }
    patch.set(path, after.get(path))
  }
  const wanted = await privateTree(dirname(tree.commonConfigPath), run, base, async (index, writeTree) => {
    await replaceEntries(index, patch, base.length)
    return (await writeTree()).trim()
  })
  return { before, proposal: wanted, omitted }
}
