import { createHash } from "node:crypto"
import { dirname } from "node:path"
import { existsSync, lstat, readFile, rename, unlink } from "../fs/resilient"
import { gitPath } from "../git/git-dir"
import type { GitPathState } from "../git/path-state"
import { errorCode, syncDirectory } from "../git/path-state-files"
import { prepareRecord } from "../git/publication-record"
import type { Images } from "./images"
import { AGREEMENTS_LOG_PATH, AGREEMENTS_PATH, ledgerPaths } from "./types"

export const markerPath = (dir: string) => gitPath(dir, "omo-agreements-publication")
export type AfterWrite = (step: string) => void | Promise<void>
type States = Record<string, GitPathState>
type Save = { head: string; commit: string; before: States }
type Pending = { original: States; current: Save; previous?: Save }

function digest(data: Pending) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex")
}

// A marker names identities for the two fixed ledger paths only.
function decode(raw: string, head: string): Pending | undefined {
  const { data, checksum }: { data: Pending; checksum: string } = JSON.parse(raw)
  if (checksum !== digest(data)) return
  const current = data.current.commit === head ? data.current : data.previous
  if (!current || current.commit !== head || current.head === head) return
  if (!ledgerPaths.every((path) => current.before[path] && data.original[path])) return
  return { original: data.original, current }
}

export async function clearMarker(path: string, after?: AfterWrite) {
  await unlink(path)
  await after?.("remove marker")
  await syncDirectory(dirname(path))
  await after?.("sync removal")
}

export async function pendingSave(path: string, head: string) {
  // The writer lock excludes another preparation. A cut before rename leaves
  // only the disposable temporary, never a partially written live marker.
  if (existsSync(path + ".tmp")) await unlink(path + ".tmp")
  const stat = await lstat(path).catch((error) => {
    if (errorCode(error) !== "ENOENT") throw error
  })
  if (!stat) return
  if (stat.isFile() && stat.size < 16384) {
    const raw = await readFile(path, "utf8")
    try {
      const record = decode(raw, head)
      if (record) return record
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error
    }
  }
  await clearMarker(path)
}

export async function saveMarker(
  path: string,
  head: string,
  commit: string,
  states: ReadonlyMap<string, GitPathState>,
  pending?: Pending,
  after?: AfterWrite,
) {
  const before = Object.fromEntries(states)
  // One atomic replacement spans both possible outcomes of update-ref. If
  // recovery stops before it moves HEAD, the earlier checkout is still valid.
  const data = { original: pending?.original ?? before, current: { head, commit, before }, previous: pending?.current }
  const temporary = path + ".tmp"
  await prepareRecord(temporary, { data, checksum: digest(data) }, () => after?.("write marker"))
  await after?.("sync marker")
  await rename(temporary, path)
  await after?.("install marker")
  await syncDirectory(dirname(path))
  await after?.("sync directory")
}

// Retiring the last rule can leave the entire new list at the start of
// the old one. Only bytes after the longest matching list are new.
export function listBase(text?: string, saved?: string, prior?: string) {
  if (!text) return
  if (prior && text.startsWith(prior) && (!saved || prior.length > saved.length || !text.startsWith(saved)))
    return prior
  if (saved && text.startsWith(saved)) return saved
}

// Checkout writes list index, list file, log index, log file. Once a later
// write is visible, an earlier index entry cannot still be waiting for us.
export function unownedStaging(
  {
    head,
    headOid,
    work,
    states,
    staged,
    base,
  }: {
    head: Images
    headOid: (path: string) => string | undefined
    work: Images
    states: ReadonlyMap<string, GitPathState>
    staged: string[]
    base: string | undefined
  },
  pending?: Pending,
) {
  if (!pending || !staged.length) return staged
  const held: string[] = []
  let passed = false
  for (const path of [AGREEMENTS_LOG_PATH, AGREEMENTS_PATH]) {
    const key = path === AGREEMENTS_PATH ? "picture" : "log"
    const prior = pending.current.before[path]
    const live = states.get(path)
    // A settlement can commit the list already on disk. That prefix
    // survives later appends without checkout having written the file.
    const needed = prior?.worktree.kind !== "file" || prior.worktree.oid !== headOid(path)
    const changed = needed && JSON.stringify(prior?.worktree) !== JSON.stringify(live?.worktree)
    const saved = head[key]
    if (changed && saved && (path === AGREEMENTS_PATH ? base === saved : work.log?.startsWith(saved))) passed = true
    if (JSON.stringify(prior?.index) !== JSON.stringify(live?.index)) passed = true
    if (passed && staged.includes(path)) held.push(path)
  }
  return held
}
