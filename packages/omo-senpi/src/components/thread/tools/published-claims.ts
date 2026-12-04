import { findDiskSessions, type DiskSession } from "../address-book"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "./ports"

/** A silent holder's published ownership is evidence even when it wrote no reservation file. */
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
