import { statSync } from "node:fs"

import { waitBlocksDelivery, type SessionWaitState } from "../gateway/session-wait-types"

/** The session file's size, the mark a stored wait is compared with; -1 when the file cannot be read. */
export function sessionFileSize(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return -1
  }
}

/**
 * Whether a wake would be refused: the carrier found the session held by a hold a delivery does not release (a Stop, an
 * interrupted run, a parent's hold) and its file has not changed since, so it does not open it again. A changed file
 * allows one new probe. The carrier asks this before it opens a session, and a send asks it before promising a wake
 * (#15457).
 */
/**
 * Whether a session the carrier found waiting for a person is still waiting (#15290): its file has not changed since the
 * probe (a person's answer lands in it) and the probe is younger than `maxAgeMs`, so the re-check opens nothing. A
 * changed file, or an old probe, allows one new probe.
 */
export function waitingSinceLastProbe(
  wait: SessionWaitState | null,
  sessionPath: string,
  now: number,
  maxAgeMs: number,
): boolean {
  return (
    wait?.wait === "waiting" && now - wait.written_at < maxAgeMs && wait.file_size === sessionFileSize(sessionPath)
  )
}

export function heldSinceLastProbe(wait: SessionWaitState | null, sessionPath: string): boolean {
  return wait?.wait === "held" && waitBlocksDelivery(wait) && wait.file_size === sessionFileSize(sessionPath)
}
