// `git log <base>..<head>` for the short, linear ranges between two looks at the memory, answered from loose objects.

import { readLooseCommit, readLooseTree, TREE_MODE, type LooseCommit, type LooseTreeEntry } from "./loose-objects"
import { memoryCommit } from "./repo-log"
import type { GitLogOptions, MemoryCommit } from "./repo-types"

const OBJECT_RANGE = /^((?:[0-9a-f]{40}|[0-9a-f]{64}))\.\.((?:[0-9a-f]{40}|[0-9a-f]{64}))$/
/** A longer range is rare (a session that slept), and there one git process costs less than reading each commit. */
const MAX_COMMITS = 64
const PATHSPEC_MAGIC = /[*?[\]\\:]|\/$/
// The characters git counts as space; a line of other Unicode spaces is not blank to it.
const BLANK = /^[ \t\r]*$/

/** The two commits of a range that always names the same history. */
export function objectRange(range: string | undefined): { readonly base: string; readonly head: string } | undefined {
  const [, base, head] = OBJECT_RANGE.exec(range ?? "") ?? []
  return base === undefined || head === undefined ? undefined : { base, head }
}

/** `undefined`: the range is long, has a merge, reaches packed history, or the options need git. */
export async function readLooseLog(
  objectsDir: string,
  options: GitLogOptions,
): Promise<readonly MemoryCommit[] | undefined> {
  const ends = objectRange(options.range)
  const { grep = [], paths = [] } = options
  if (ends === undefined || options.since !== undefined) return undefined
  if (!paths.every(isLiteralPathspec) || grep.some((text) => text.includes("\n"))) return undefined

  const range = await linearRange(objectsDir, ends.base, ends.head)
  if (range === undefined) return undefined
  const selected: MemoryCommit[] = []
  for (const { oid, commit, parent } of range) {
    if (options.limit !== undefined && selected.length >= options.limit) break
    if (!grep.every((text) => commit.message.includes(text))) continue
    if (paths.length === 0 && options.includePaths !== true) {
      selected.push(toMemoryCommit(oid, commit))
      continue
    }
    const changed = await changedPaths(objectsDir, parent.tree, commit.tree)
    if (changed === undefined) return undefined
    if (paths.length > 0 && !changed.some((path) => matchesPathspec(path, paths))) continue
    selected.push({ ...toMemoryCommit(oid, commit), ...(options.includePaths === true ? { paths: changed } : {}) })
  }
  return selected
}

export function isLiteralPathspec(path: string): boolean {
  return path !== "" && !PATHSPEC_MAGIC.test(path)
}

/** Whether git selects `path` for one of these literal pathspecs: the file itself, or a directory above it. */
export function matchesPathspec(path: string, pathspecs: readonly string[]): boolean {
  return pathspecs.some((spec) => path === spec || path.startsWith(`${spec}/`))
}

interface RangeCommit {
  readonly oid: string
  readonly commit: LooseCommit
  readonly parent: LooseCommit
}

/** Newest first, as git lists a line of single-parent commits. */
async function linearRange(objectsDir: string, base: string, head: string): Promise<RangeCommit[] | undefined> {
  const range: RangeCommit[] = []
  if (base === head) return range
  let oid = head
  let commit = await readLooseCommit(objectsDir, oid)
  while (commit !== undefined && commit.parents.length === 1 && range.length < MAX_COMMITS) {
    const [parentOid = ""] = commit.parents
    const parent = await readLooseCommit(objectsDir, parentOid)
    if (parent === undefined) return undefined
    range.push({ oid, commit, parent })
    if (parentOid === base) return range
    oid = parentOid
    commit = parent
  }
  return undefined
}

/** The paths `git log --name-only --no-renames` lists for a commit, in git's order. */
async function changedPaths(objectsDir: string, before: string, after: string): Promise<string[] | undefined> {
  const changed: string[] = []
  const readable = await collectChanges(objectsDir, before, after, "", changed)
  if (!readable) return undefined
  return changed.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
}

async function collectChanges(
  objectsDir: string,
  before: string | undefined,
  after: string | undefined,
  prefix: string,
  changed: string[],
): Promise<boolean> {
  if (before === after) return true
  const [old, now] = await Promise.all([treeEntries(objectsDir, before), treeEntries(objectsDir, after)])
  if (old === undefined || now === undefined) return false
  for (const name of new Set([...old.keys(), ...now.keys()])) {
    const left = old.get(name)
    const right = now.get(name)
    if (left?.oid === right?.oid && left?.mode === right?.mode) continue
    const path = `${prefix}${name}`
    // A file that became a directory is a deletion plus additions, and the other way round.
    if (isFile(left) || isFile(right)) changed.push(path)
    if (!(await collectChanges(objectsDir, treeOid(left), treeOid(right), `${path}/`, changed))) return false
  }
  return true
}

async function treeEntries(
  objectsDir: string,
  oid: string | undefined,
): Promise<ReadonlyMap<string, LooseTreeEntry> | undefined> {
  if (oid === undefined) return new Map()
  const entries = await readLooseTree(objectsDir, oid)
  return entries === undefined ? undefined : new Map(entries.map((entry) => [entry.name, entry]))
}

function isFile(entry: LooseTreeEntry | undefined): boolean {
  return entry !== undefined && entry.mode !== TREE_MODE
}

function treeOid(entry: LooseTreeEntry | undefined): string | undefined {
  return entry?.mode === TREE_MODE ? entry.oid : undefined
}

function toMemoryCommit(sha: string, commit: LooseCommit): MemoryCommit {
  const { subject, body } = splitMessage(commit.message)
  return memoryCommit({
    sha,
    subject,
    body,
    authorName: commit.authorName,
    authorEmail: commit.authorEmail,
    committedAt: strictIsoDate(commit.committedAtSeconds, commit.committerZone),
  })
}

/** git's `%s` and `%b`: the first paragraph on one line, then the text after the blank lines that follow it. */
function splitMessage(message: string): { readonly subject: string; readonly body: string } {
  const lines = message.split("\n")
  const isBlank = (line: string | undefined) => line !== undefined && BLANK.test(line)
  let index = 0
  while (isBlank(lines[index])) index += 1
  const subject: string[] = []
  for (; index < lines.length && !isBlank(lines[index]); index += 1)
    subject.push((lines[index] ?? "").replace(/[ \t\r]+$/, ""))
  while (isBlank(lines[index])) index += 1
  return { subject: subject.join(" "), body: lines.slice(index).join("\n") }
}

/** git's `%cI`, with UTC as "+00:00". */
function strictIsoDate(seconds: number, zone: string): string {
  const offsetMinutes = (zone.startsWith("-") ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5)))
  const local = new Date((seconds + offsetMinutes * 60) * 1000).toISOString().slice(0, 19)
  return `${local}${zone.slice(0, 3)}:${zone.slice(3, 5)}`
}
