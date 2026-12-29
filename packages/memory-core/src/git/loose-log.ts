// `git log <base>..<head>` for the short, linear ranges between two looks at the memory, answered from loose objects.

import { readLooseCommit, readLooseTree, TREE_MODE, type LooseCommit, type LooseTreeEntry } from "./loose-objects"
import { memoryCommit } from "./repo-log"
import type { GitLogOptions, MemoryCommit } from "./repo-types"

const OBJECT_RANGE = /^([0-9a-f]{40,})\.\.([0-9a-f]{40,})$/
/** A longer range is rare (a session that slept), and there one git process costs less than reading each commit. */
const MAX_COMMITS = 64
const NO_ENTRIES: ReadonlyMap<string, LooseTreeEntry> = new Map()
const PATHSPEC_MAGIC = /[*?[\]\\:]|\/$/
// The first paragraph, then the text after the blank lines that follow it. git counts only these characters as space.
const MESSAGE = /^(?:[ \t\r]*\n)*((?:[^\n]*[^ \t\r\n][^\n]*(?:\n|$))*)(?:[ \t\r]*\n)*([^]*)/

// A caller that found nothing to report asks again from the same old commit at every new head. Its answer for the part
// it already saw cannot change, so only the new commits are read. Unbounded queries are not kept.
const KEPT_ANSWERS = 16
const kept = new Map<string, { readonly head: string; readonly commits: readonly MemoryCommit[] }>()

export async function readRangeLog(
  objectsDir: string,
  options: GitLogOptions,
  logWithGit: () => Promise<readonly MemoryCommit[]>,
): Promise<readonly MemoryCommit[]> {
  const [, base, head] = OBJECT_RANGE.exec(options.range ?? "") ?? []
  if (!base || !head || options.since !== undefined || options.grep?.some((text) => text.includes("\n")))
    return logWithGit()
  if (options.paths?.some((path) => !isLiteralPathspec(path))) return logWithGit()
  const loose = await readLooseRange(objectsDir, base, head, options)
  if (loose !== undefined || options.limit === undefined) return loose ?? logWithGit()

  const key = JSON.stringify([objectsDir, { ...options, range: base }])
  const seen = kept.get(key)
  const added = seen && (await readLooseRange(objectsDir, seen.head, head, options))
  const commits = seen && added ? [...added, ...seen.commits].slice(0, options.limit) : await logWithGit()
  if (kept.size >= KEPT_ANSWERS) kept.clear()
  kept.set(key, { head, commits })
  return commits
}

export function isLiteralPathspec(path: string): boolean {
  return path !== "" && !PATHSPEC_MAGIC.test(path)
}

/** Whether git selects `path` for one of these literal pathspecs: the file itself, or a directory above it. */
export function matchesPathspec(path: string, pathspecs: readonly string[]): boolean {
  return pathspecs.some((spec) => path === spec || path.startsWith(`${spec}/`))
}

/** Newest first. `undefined`: the range is long, has a merge, or reaches packed history. */
async function readLooseRange(
  objectsDir: string,
  base: string,
  head: string,
  { grep = [], includePaths, limit = Infinity, paths = [] }: GitLogOptions,
): Promise<readonly MemoryCommit[] | undefined> {
  const selected: MemoryCommit[] = []
  let oid = head
  let commit = await readLooseCommit(objectsDir, head)
  for (let steps = 0; oid !== base; steps += 1) {
    const [parentOid = "", otherParent] = commit?.parents ?? []
    const parent = parentOid && (await readLooseCommit(objectsDir, parentOid))
    if (!commit || !parent || otherParent !== undefined || steps === MAX_COMMITS) return undefined
    const { message, tree } = commit
    if (selected.length < limit && grep.every((text) => message.includes(text))) {
      const files = includePaths || paths.length > 0 ? await changedFiles(objectsDir, parent.tree, tree) : []
      const changed = files?.map((file) => file.path)
      if (!changed) return undefined
      if (paths.length === 0 || changed.some((path) => matchesPathspec(path, paths)))
        selected.push({ ...toMemoryCommit(oid, commit), ...(includePaths && { paths: changed }) })
    }
    oid = parentOid
    commit = parent
  }
  return selected
}

export interface ChangedFile {
  readonly path: string
  /** What the file is afterwards; absent when it is gone. */
  readonly entry: LooseTreeEntry | undefined
}

/** The files that differ between two trees, as `git diff --no-renames` lists them and in its order. */
export async function changedFiles(
  objectsDir: string,
  before: string | undefined,
  after: string | undefined,
  prefix = "",
): Promise<readonly ChangedFile[] | undefined> {
  if (before === after) return []
  const [old, now] = await Promise.all(
    [before, after].map((oid) => (oid ? readLooseTree(objectsDir, oid) : NO_ENTRIES)),
  )
  if (!old || !now) return undefined
  const changed: ChangedFile[] = []
  for (const name of new Set([...old.keys(), ...now.keys()])) {
    const left = old.get(name)
    const right = now.get(name)
    if (left?.oid === right?.oid && left?.mode === right?.mode) continue
    const path = `${prefix}${name}`
    // A file that became a directory is a deletion plus additions, and the other way round.
    if (isFile(left) || isFile(right)) changed.push({ path, entry: isFile(right) ? right : undefined })
    const below = await changedFiles(objectsDir, treeOid(left), treeOid(right), `${path}/`)
    if (!below) return undefined
    changed.push(...below)
  }
  return changed.sort((left, right) => comparePaths(left.path, right.path))
}

/** git orders paths by their bytes. */
export function comparePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right))
}

function isFile(entry: LooseTreeEntry | undefined): boolean {
  return entry !== undefined && entry.mode !== TREE_MODE
}

function treeOid(entry: LooseTreeEntry | undefined): string | undefined {
  return entry?.mode === TREE_MODE ? entry.oid : undefined
}

function toMemoryCommit(sha: string, commit: LooseCommit): MemoryCommit {
  const { author, email, message, time, zone } = commit
  const [, subject = "", body = ""] = MESSAGE.exec(message) ?? []
  // "-0330" is 3 hours and 30 minutes, not 330 minutes.
  const offsetMinutes = Number(zone) - Math.trunc(Number(zone) / 100) * 40
  const local = new Date((time + offsetMinutes * 60) * 1000).toISOString().slice(0, 19)
  return memoryCommit({
    sha,
    subject: subject.replace(/[ \t\r]*(?:\n|$)/g, " ").trimEnd(),
    body,
    authorName: author,
    authorEmail: email,
    committedAt: local + zone.replace(/..$/, ":$&"),
  })
}
