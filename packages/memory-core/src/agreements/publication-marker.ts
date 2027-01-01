import { createHash } from "node:crypto"
import { dirname } from "node:path"
import { existsSync, lstat, readFile, rename, unlink } from "../fs/resilient"
import { gitPath } from "../git/git-dir"
import type { GitPathState } from "../git/path-state"
import { errorCode, syncDirectory } from "../git/path-state-files"
import { prepareRecord } from "../git/publication-record"
import { ledgerPaths } from "./types"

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
