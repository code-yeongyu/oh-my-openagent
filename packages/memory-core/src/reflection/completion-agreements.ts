import { dirname } from "node:path"
import { logMaterial, type LogMaterial } from "./completion-log-material"
import { privateTree, type TreeGit } from "../git/private-index"
import { gitArgs } from "../git/repo-arguments"
import { parseCatFileBatch } from "../git/repo-tree"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import { isAgreementFile } from "../memfs/agreement-paths"
import { dreamGit, readEntries, replaceEntries } from "./completion-dream-index"
import { literalPathspecRunner, renameSources } from "./completion-repair"
import type { CompletionValidationOptions } from "./completion-validation"
import type { ReflectionWorktree } from "./worktree"

// A reflection can publish intermediate commits. Inspect even versions since replaced,
// but only remove a file from the proposed tree if its final version still leaks a row.
async function inspectVersions(
  tree: ReflectionWorktree,
  run: TreeGit,
  before: ReadonlyMap<string, string>,
  rows: LogMaterial,
  input: {
    current?: ReadonlyMap<string, string>
    history?: string
    delta?: [string, string]
  },
) {
  const raw = gitArgs("--raw", "--no-abbrev", "--no-renames", "-z")
  const history = input.history
    ? await run([...STABLE_LOG_OUTPUT, "log", "-m", "--format=", ...raw, input.history, "--"])
    : ""
  const delta = input.delta ? await run(["diff", ...raw, ...input.delta, "--"]) : ""
  const fields = (history + delta).split("\0")
  let touched = false
  const ids = new Set<string>()
  const versions = []
  // A row already in an ordinary note anywhere in either tree is not new.
  if (input.current && !rows.empty) {
    for (const entries of new Set([before, input.current]))
      for (const [path, entry] of entries)
        if (entry.startsWith("100") && path.endsWith(".md") && !isAgreementFile(path)) ids.add(entry.slice(7))
  }
  const existing = [...ids]
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const path = fields[i + 1] ?? ""
    if (isAgreementFile(path)) touched = true
    else if (!rows.empty) {
      const [, mode, , oid] = (fields[i] ?? "").split(" ")
      if (!oid || mode === "000000" || before.get(path) === mode + " " + oid) continue
      const blob = mode?.startsWith("100") || mode === "120000"
      if (blob) ids.add(oid)
      versions.push({ path, oid, blob })
    }
  }
  const copies = new Map<string, Set<string>>()
  if (versions.length || existing.length) {
    const batch = await tree.exec.run(["cat-file", "--batch"], {
      cwd: tree.dir,
      timeoutMs: 30000,
      stdin: [...ids].map((id) => id + "\n").join(""),
    })
    if (batch.code) throw new Error(batch.stderr.trim())
    const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
    const blob = (id: string) => {
      const text = blobs.get(id)
      if (text === undefined) throw new Error("Missing child blob")
      return text
    }
    for (const oid of existing) rows.exclude(blob(oid))
    for (const version of versions) {
      const { path, oid } = version
      if ((before.has(path) || !rows.contains(path)) && !(version.blob && rows.contains(blob(oid)))) continue
      const versionsWithCopies = copies.get(path) ?? new Set<string>()
      versionsWithCopies.add(oid)
      copies.set(path, versionsWithCopies)
    }
  }
  return { touched, copies }
}

// Git folds the first paragraph into the subject. Check both forms of the child's message.
async function copiedMessage(run: TreeGit, rows: LogMaterial, base: string, tip: string) {
  return (
    !rows.empty &&
    tip !== base &&
    rows.contains(await run([...STABLE_LOG_OUTPUT, "log", "--format=%B%x00%s", "-z", base + ".." + tip, "--"]))
  )
}

// Check the published history and the actual merge under the writer lock. Only
// the original proposal supplies messages, never a generated subject or trailer.
export async function containsParentOperation(
  tree: ReflectionWorktree,
  head: string,
  tip: string,
  result: string,
  messageTip?: string,
) {
  const run = dreamGit(tree)
  const [before, current] = await Promise.all([readEntries(run, tree.baseSha), readEntries(run, head)])
  const rows = await logMaterial(run, before, current)
  const { touched, copies } = await inspectVersions(tree, run, before, rows, {
    current,
    history: tree.baseSha + ".." + tip,
    delta: [head, result],
  })
  return touched || copies.size > 0 || (messageTip !== undefined && copiedMessage(run, rows, tree.baseSha, messageTip))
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
  const current = head === base ? before : await readEntries(run, head)
  const rows = await logMaterial(run, before, current)
  const { touched, copies } = await inspectVersions(tree, run, before, rows, { current, history: base + ".." + tip })
  const finalCopies = async (result: string, history = false) => {
    if (rows.empty) return []
    const checked = await inspectVersions(
      tree,
      run,
      before,
      rows,
      history ? { history: base + ".." + result } : { delta: [base, result] },
    )
    return [...checked.copies.keys()]
  }
  if (
    !touched &&
    !copies.size &&
    !(await copiedMessage(run, rows, base, tip)) &&
    !options.restoredPaths?.some(isAgreementFile) &&
    !(
      options.child &&
      (await run(["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD", "--"]))
        .split("\0")
        .some(isAgreementFile)
    )
  )
    return { before, proposal: tip, refused: false, finalCopies }

  await options.onAgreementRefusal?.(tip)
  const after = await readEntries(run, tip)
  const omitted = new Set(
    changed.filter((path) => isAgreementFile(path) || copies.get(path)?.has(after.get(path)?.split(" ")[1] ?? "")),
  )
  // Undo moves out of the ledger. A move into it leaves a deleted source
  // for the ordinary lost-line check to judge against the surviving notes.
  for (const [to, from] of await renameSources(literalPathspecRunner(tree.exec, tree.dir), base, tip)) {
    if (isAgreementFile(from)) omitted.add(to)
    else if (omitted.has(to) && !isAgreementFile(to)) omitted.add(from)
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
  return { before, proposal: wanted, refused: true, finalCopies }
}
