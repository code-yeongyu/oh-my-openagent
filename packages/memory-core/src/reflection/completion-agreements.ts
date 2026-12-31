import { dirname } from "node:path"
import { logMaterial, type LogMaterial } from "./completion-log-material"
import { privateTree, type TreeGit } from "../git/private-index"
import { parseCatFileBatch } from "../git/repo-tree"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import { isAgreementFile } from "../memfs/agreement-paths"
import { dreamGit, readEntries, replaceEntries } from "./completion-dream-index"
import { literalPathspecRunner, renameSources } from "./completion-repair"
import type { CompletionValidationOptions } from "./completion-validation"
import type { ReflectionWorktree } from "./worktree"

// A reflection can publish intermediate commits. Inspect even versions since replaced,
// but only remove a file from the proposed tree if its final version still leaks a row.
async function inspectHistory(
  tree: ReflectionWorktree,
  run: TreeGit,
  base: string,
  tip: string,
  before: ReadonlyMap<string, string>,
  rows: LogMaterial,
) {
  const range = base + ".." + tip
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
      range,
      "--",
    ])
  ).split("\0")
  let touched = false
  const ids = new Set<string>()
  const versions = []
  // Git folds the first paragraph into the subject. Check both representations.
  const message =
    !rows.empty && rows.contains(await run([...STABLE_LOG_OUTPUT, "log", "--format=%B%x00%s", "-z", range, "--"]))
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const path = fields[i + 1] ?? ""
    if (isAgreementFile(path)) touched = true
    else if (!rows.empty) {
      const [, mode, , oid] = (fields[i] ?? "").split(" ")
      if (!oid || !(mode?.startsWith("100") || mode === "120000")) continue
      const entry = before.get(path)
      const original = entry?.startsWith("160") ? undefined : entry?.split(" ")[1]
      if (original === oid) continue
      if (original) ids.add(original)
      ids.add(oid)
      versions.push({ path, original, oid })
    }
  }
  const copies = new Map<string, Set<string>>()
  if (ids.size) {
    const batch = await tree.exec.run(["cat-file", "--batch"], {
      cwd: tree.dir,
      timeoutMs: 30000,
      stdin: [...ids].join("\n") + "\n",
    })
    if (batch.code) throw new Error(batch.stderr.trim())
    const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
    const blob = (id: string) => {
      const text = blobs.get(id)
      if (text === undefined) throw new Error("Missing child blob")
      return text
    }
    for (const { path, original, oid } of versions) {
      if (!rows.introduced(original ? blob(original) : "", blob(oid))) continue
      const versionsWithCopies = copies.get(path) ?? new Set<string>()
      versionsWithCopies.add(oid)
      copies.set(path, versionsWithCopies)
    }
  }
  return { touched, copies, message }
}

// Recheck under the writer lock. A command may have added a matching operation
// between validation and the merge, even when the two notes do not conflict.
export async function containsParentOperation(tree: ReflectionWorktree, head: string, tip: string) {
  const run = dreamGit(tree)
  const rows = await logMaterial(run, await readEntries(run, head))
  if (rows.empty) return false
  const { copies, message } = await inspectHistory(
    tree,
    run,
    tree.baseSha,
    tip,
    await readEntries(run, tree.baseSha),
    rows,
  )
  return message || copies.size > 0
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
  const rows = await logMaterial(run, before, head === base ? before : await readEntries(run, head))
  const { touched, copies, message } = await inspectHistory(tree, run, base, tip, before, rows)
  if (
    !touched &&
    !copies.size &&
    !message &&
    !options.restoredPaths?.some(isAgreementFile) &&
    !(
      options.child &&
      (await run(["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD", "--"]))
        .split("\0")
        .some(isAgreementFile)
    )
  )
    return { before, proposal: tip, refused: false }

  await options.onAgreementRefusal?.(tip)
  const after = await readEntries(run, tip)
  const omitted = new Set(
    changed.filter((path) => isAgreementFile(path) || copies.get(path)?.has(after.get(path)?.split(" ")[1] ?? "")),
  )
  // Undo moves out of the ledger. A move into it leaves a deleted source
  // for the ordinary lost-line check to judge against the surviving notes.
  for (const [to, from] of await renameSources(literalPathspecRunner(tree.exec, tree.dir), base, tip)) {
    if (isAgreementFile(from)) omitted.add(to)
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
  return { before, proposal: wanted, refused: true }
}
