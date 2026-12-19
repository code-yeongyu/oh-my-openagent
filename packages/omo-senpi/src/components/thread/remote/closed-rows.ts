import type { RemoteSessionRow, RemoteSessionsPort, RemoteThreadSurface } from "./ports"

const rowKey = (row: RemoteSessionRow): string => `${row.device}\u0000${row.durable_id ?? row.session_id}`

/** How long a close/reopen mark is kept before expiring if its row never reappears in a listing (#14181 L3). */
export const CLOSED_ROW_MARK_MAX_AGE_MS = 15 * 60_000

/** Maximum number of pending close/reopen marks retained per sessions port (#14181 L3). */
export const CLOSED_ROW_MARK_MAX_ENTRIES = 512

export type ClosedRowsOptions = {
  readonly now?: () => number
  readonly maxAgeMs?: number
  readonly maxMarks?: number
}

type Mark =
  | { readonly kind: "closed"; readonly updated_ms: number; readonly recorded_ms: number; readonly file?: string }
  | { readonly kind: "reopened"; readonly updated_ms: number; readonly recorded_ms: number; readonly key: string }

// One ledger per sessions port: every tool surface built over the same port shares it, and the port keeps one identity
// for the caches keyed by it (transcript-tail.ts).
const wrapped = new WeakMap<RemoteSessionsPort, RemoteSessionsPort>()

/**
 * #14170: the account listing lags a close and a reopen (it can serve a session's last snapshot for minutes), and it
 * never names a session's file. A thread this surface closed, or one its holder answered nothing runs (#14273), reads
 * `ended` and carries the file its unload named (`session_file`), so it is neither answered as already live nor reopened
 * from a folder, until the listing shows activity newer than the close (someone reopened it). The close itself is
 * activity on the holder (its unload is written to the transcript), so the mark is measured from the holder's own record
 * of the close when the unload answered one, never from the row as it was listed before the close. A thread this surface reopened reads live under the key its device located it
 * by, so the next op reaches the reopened session instead of the closed one's key, until the listing shows that key.
 * Marks are bounded by age and count (#14181) so threads absent from later listings cannot accumulate unboundedly.
 */
export function withClosedRows(remote: RemoteThreadSurface, options?: ClosedRowsOptions): RemoteThreadSurface {
  if (options === undefined) {
    const known = wrapped.get(remote.sessions)
    if (known !== undefined) return { ...remote, sessions: known }
  }
  const now = options?.now ?? Date.now
  const maxAgeMs = options?.maxAgeMs ?? CLOSED_ROW_MARK_MAX_AGE_MS
  const maxMarks = options?.maxMarks ?? CLOSED_ROW_MARK_MAX_ENTRIES
  const marks = new Map<string, Mark>()
  const prune = (at: number): void => {
    for (const [key, mark] of marks) {
      if (at - mark.recorded_ms > maxAgeMs) marks.delete(key)
      else break
    }
  }
  const record = (key: string, mark: Mark): void => {
    prune(mark.recorded_ms)
    marks.delete(key)
    marks.set(key, mark)
    while (marks.size > maxMarks) {
      const oldest = marks.keys().next()
      if (oldest.done) break
      marks.delete(oldest.value)
    }
  }
  const settle = (row: RemoteSessionRow): RemoteSessionRow => {
    const key = rowKey(row)
    const mark = marks.get(key)
    if (mark === undefined) return row
    if (row.updated_ms > mark.updated_ms || (mark.kind === "reopened" && row.session_id === mark.key)) {
      marks.delete(key)
      return row
    }
    return mark.kind === "closed"
      ? { ...row, state: "ended", ...(mark.file === undefined ? {} : { session_file: mark.file }) }
      : { ...row, session_id: mark.key, state: row.state === "ended" ? "idle" : row.state, source: "live" }
  }
  const settleRows = (rows: readonly RemoteSessionRow[]): RemoteSessionRow[] => {
    prune(now())
    return rows.map(settle)
  }
  const { listing } = remote.sessions
  const sessions: RemoteSessionsPort = {
    ...remote.sessions,
    sessions: async (filter) => settleRows(await remote.sessions.sessions(filter)),
    ...(listing === undefined
      ? {}
      : {
          listing: async (filter) => {
            const listed = await listing(filter)
            return { ...listed, rows: settleRows(listed.rows) }
          },
        }),
    closed: (row, file, at) => {
      const known = file ?? row.session_file
      record(rowKey(row), {
        kind: "closed",
        updated_ms: Math.max(row.updated_ms, at ?? row.updated_ms),
        recorded_ms: now(),
        ...(known === undefined ? {} : { file: known }),
      })
    },
    reopened: (row, key) =>
      record(rowKey(row), { kind: "reopened", updated_ms: row.updated_ms, recorded_ms: now(), key }),
  }
  if (options === undefined) wrapped.set(remote.sessions, sessions)
  return { ...remote, sessions }
}
