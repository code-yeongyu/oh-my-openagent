import { findDiskSessions, type DiskSession } from "../address-book"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "./ports"

/**
 * The session files of the threads the gateway published on an endpoint that did not answer this listing (#16025). A send
 * finds a thread's holder through that same record (`sendView`), and an endpoint that names no claim file for a thread (a
 * terminal never does) left the listing reading it as an unclaimed, inactive thread while the send refused it for its
 * silent holder. Each file is claimed for that holder as its own claim file would be, so both read the thread `unknown`.
 */
export async function publishedClaims(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  sessionsDirectory: string,
): Promise<readonly DiskSession[]> {
  const silent = current.hosts
    .filter((host) => (host.error !== undefined || host.alive === false) && host.reason !== "dead")
    .map((host) => host.socket)
  if (silent.length === 0) return []
  const claimed = new Set(current.disk.flatMap((session) => (session.source_host === null ? [] : [session.durable_id])))
  return (await options.store.sessionsPublishedOn(silent))
    .filter((published) => !claimed.has(published.durable_id))
    .flatMap((published) =>
      findDiskSessions(sessionsDirectory, published.durable_id, { id_only: true }).map((session) => ({
        ...session,
        source_host: published.socket,
      })),
    )
}
