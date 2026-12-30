import { randomUUID } from "node:crypto"
import { appendFile, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import type { CustodyRecord } from "./custody-log"
import { processScope, processState } from "./process-scope"

// The custody log's recovery step (security design 8.2, the security owner's ruling on review 6065026586), run under
// the log's lock: an operation whose starter is provably gone is closed as `interrupted`, under the operation's own
// principal and capability, with the cause as its code. A starter that is alive is never closed by anyone but itself,
// however long it runs; one whose pid now names a process that started at another time is gone (D22-17). A starter
// from another process-number space is never judged here: its operation is closed as `starter_scope_unreachable` only
// once it reaches the retention horizon; one written before D22-17 (no scope) whose pid is still taken is closed there as
// `starter_legacy_unverified`. One whose scope or start identity could not be read (written as null) is unknown, never
// "no scope": it is closed only at the horizon, as `starter_identity_unknown` (decision D22-20). Only a `started` record that names no
// process falls back to a deadline.
// Records past retention whose operation is closed are dropped; every other line, a line that does not parse included,
// is kept byte for byte.

const RETENTION_MS = 90 * 24 * 60 * 60 * 1000
/** For a `started` record that names no process: past this, nothing is waiting on it. */
const OPERATION_DEADLINE_MS = 60 * 60 * 1000
const WINDOWS_SHARING_CODES = new Set(["EPERM", "EACCES", "EBUSY"])
const WINDOWS_SHARING_RETRY_MS = [5, 10, 20, 40, 80, 150, 250, 450, 500] as const

const errorCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

async function retryOnWindowsSharing<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (error) {
      const pause = WINDOWS_SHARING_RETRY_MS[attempt]
      const code = errorCode(error)
      if (
        process.platform !== "win32" ||
        pause === undefined ||
        code === undefined ||
        !WINDOWS_SHARING_CODES.has(code)
      ) {
        throw error
      }
      await delay(pause)
    }
  }
}

async function readLog(path: string): Promise<string> {
  try {
    return await retryOnWindowsSharing(() => readFile(path, "utf8"))
  } catch (error) {
    if (errorCode(error) === "ENOENT") return ""
    throw error
  }
}

function parse(line: string): CustodyRecord | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as CustodyRecord) : undefined
  } catch {
    return undefined
  }
}

type Interruption =
  | "starter_ended"
  | "starter_scope_unreachable"
  | "starter_identity_unknown"
  | "starter_legacy_unverified"
  | "deadline_passed"

async function interruption(record: CustodyRecord, now: number, own: string | null): Promise<Interruption | undefined> {
  const age = now - Date.parse(record.at)
  if (typeof record.pid !== "number") return age >= OPERATION_DEADLINE_MS ? "deadline_passed" : undefined
  const state = await processState(
    {
      pid: record.pid,
      ...(record.starter_start === undefined ? {} : { start: record.starter_start }),
      ...(record.starter_scope === undefined ? {} : { scope: record.starter_scope }),
    },
    own,
  )
  if (state === "gone") return "starter_ended"
  if (age < RETENTION_MS) return undefined
  if (state === "elsewhere") return "starter_scope_unreachable"
  if (state === "unknown") return "starter_identity_unknown"
  // A record from before D22-17 names its starter by pid alone, which a live process may since have taken.
  return record.starter_scope === undefined ? "starter_legacy_unverified" : undefined
}

// Past retention, and its operation closed (security design 8.2): an operation still open keeps its records.
const expired = (record: CustodyRecord | undefined, now: number, closed: ReadonlySet<string>): boolean => {
  const at = record === undefined ? Number.NaN : Date.parse(record.at)
  return record !== undefined && closed.has(record.operation_id) && Number.isFinite(at) && now - at >= RETENTION_MS
}

export async function recoverCustodyLog(path: string, now: number): Promise<void> {
  const text = await readLog(path)
  const lines = text.split("\n").filter(Boolean)
  const closed = new Set(
    lines
      .map(parse)
      .filter((record) => record?.phase === "terminal")
      .map((record) => record?.operation_id ?? ""),
  )
  const kept = lines.filter((line) => !expired(parse(line), now, closed))
  if (kept.length !== lines.length) {
    const staging = `${path}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(staging, kept.map((line) => `${line}\n`).join(""), { mode: 0o600 })
    try {
      await retryOnWindowsSharing(() => rename(staging, path))
    } catch (error) {
      await unlink(staging).catch(() => undefined)
      throw error
    }
  }
  const records = kept.map(parse).filter((record) => record !== undefined)
  const ended = new Set(records.filter((record) => record.phase === "terminal").map((record) => record.operation_id))
  const open = records.filter((record) => record.phase === "started" && !ended.has(record.operation_id))
  const own = await processScope()
  const causes = await Promise.all(open.map((record) => interruption(record, now, own)))
  const closings = open.flatMap<CustodyRecord>((record, index) => {
    const cause = causes[index]
    if (cause === undefined) return []
    return [
      {
        id: randomUUID(),
        at: new Date(now).toISOString(),
        operation_id: record.operation_id,
        principal: record.principal,
        capability: record.capability,
        destination: "store",
        phase: "terminal",
        outcome: "interrupted",
        code: cause,
      },
    ]
  })
  if (closings.length > 0) await appendFile(path, closings.map((record) => `${JSON.stringify(record)}\n`).join(""))
}
