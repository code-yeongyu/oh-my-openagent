import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"

/**
 * senpi's session-holder records (senpi `core/session-holders.ts`): a process that has a session file open publishes
 * `<sessions>/<project>/session-holders/<encodeURIComponent sessionId>/<pid>.json`, and a starting process holds
 * `start.claim` until its holder record is published. A host session's record names its host endpoint
 * (`host_instance`/`host_socket`); a standalone terminal's names neither.
 */
type HolderRecord = {
  readonly pid?: unknown
  readonly cwd?: unknown
  readonly host_instance?: unknown
  readonly host_socket?: unknown
  readonly processStartedAtMs?: unknown
}

const HOLDER_RECORD = /^\d+\.json$/
const START_CLAIM = "start.claim"
/** The record's start time is floored to the second; leave room for the clock difference against `process.uptime()`. */
const STARTED_AT_TOLERANCE_MS = 3_000

function holderRecord(path: string): HolderRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    return typeof parsed === "object" && parsed !== null ? (parsed as HolderRecord) : undefined
  } catch {
    return undefined
  }
}

export type StandaloneHolderCheck = {
  readonly durableId: string
  readonly sessionPath: string
  readonly cwd: string
}

/**
 * Whether senpi's own holder records prove this process holds `sessionPath` as a standalone terminal: its
 * `<pid>.json` record (or the `start.claim` a starting process publishes) names this pid, this cwd and this process's
 * start time, carries no host endpoint, and no other holder record stands beside it. Anything missing, unreadable or
 * contradictory answers false, so the caller keeps the normal wake and recovery.
 */
export function heldByThisStandaloneProcess(input: StandaloneHolderCheck): boolean {
  const pid = process.pid
  const startedAt = Math.floor(Date.now() - process.uptime() * 1_000)
  const directory = join(dirname(input.sessionPath), "session-holders", encodeURIComponent(input.durableId))
  let names: readonly string[]
  try {
    names = readdirSync(directory)
  } catch {
    return false
  }
  if (names.some((name) => HOLDER_RECORD.test(name) && name !== `${pid}.json`)) return false
  // A published holder record is the whole truth for this process; a starting process only has its claim so far.
  const record = holderRecord(join(directory, `${pid}.json`)) ?? holderRecord(join(directory, START_CLAIM))
  if (record === undefined) return false
  return (
    record.pid === pid &&
    record.cwd === input.cwd &&
    record.host_instance === undefined &&
    record.host_socket === undefined &&
    typeof record.processStartedAtMs === "number" &&
    Math.abs(record.processStartedAtMs - startedAt) <= STARTED_AT_TOLERANCE_MS
  )
}
