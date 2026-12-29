import { findDiskSessions, toThreadAddressEntries } from "../address-book"
import { workspaceEntries } from "../addressing"
import type { listDiskSessions } from "../disk-list"
import { createRetirementReader } from "../retired"
import { addressBook } from "./internals"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "./ports"

/** Select from the caller's bounded scan and the same published ownership that a send reads. */
export async function listCandidates(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  scanned: ReturnType<typeof listDiskSessions>,
  root: Parameters<typeof workspaceEntries>[1],
  sessionsDirectory: string | undefined,
  allScope: boolean | undefined,
) {
  const silent = current.hosts
    .filter((host) => (host.error !== undefined || host.alive === false) && host.reason !== "dead")
    .map((host) => host.socket)
  const owners =
    sessionsDirectory === undefined || silent.length === 0
      ? []
      : await options.store.sessionsPublishedOn(silent).catch(() => undefined)
  const known = new Map([...scanned.sessions, ...current.disk].map((session) => [session.durable_id, session]))
  const claims =
    sessionsDirectory === undefined
      ? []
      : owners?.flatMap((owner) => {
          const cached = known.get(owner.durable_id)
          return (
            cached === undefined ? findDiskSessions(sessionsDirectory, owner.durable_id, { id_only: true }) : [cached]
          ).map((session) => ({ ...session, source_host: owner.socket }))
        })
  const book = addressBook(options, current, [...scanned.sessions, ...(claims ?? [])])
  const scoped = allScope === true ? [] : workspaceEntries(toThreadAddressEntries(book), root)
  const scopedIds = allScope === true ? null : new Set(scoped.map((entry) => entry.thread_id))
  const inScope = (id: string) => scopedIds === null || scopedIds.has(id)
  const retirement = sessionsDirectory === undefined ? undefined : createRetirementReader(sessionsDirectory)
  const visible = current.sessions.filter((session) => {
    const id = session.durableSessionId ?? session.sessionId
    return inScope(id) && (retirement === undefined || retirement(id) === undefined)
  })
  const listed = new Set(visible.map((session) => session.durableSessionId ?? session.sessionId))
  const scannedIds = new Set(scanned.sessions.map((session) => session.durable_id))
  // A failed ownership read proves neither an unclaimed row nor a stopped former holder. Keep supported live rows.
  const inactive =
    owners === undefined
      ? []
      : book.filter(
          (entry) =>
            entry.status !== "live" &&
            (entry.error_note !== undefined || scannedIds.has(entry.thread_id)) &&
            !listed.has(entry.thread_id) &&
            inScope(entry.thread_id) &&
            (retirement === undefined || retirement(entry.thread_id) === undefined),
        )
  return { book, visible, listed, inactive, unanswered: silent.length }
}
