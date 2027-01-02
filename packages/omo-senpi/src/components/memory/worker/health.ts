import { readFile, readdir, stat } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import type { ReflectionOutcome } from "@oh-my-opencode/memory-core"

import { failureFingerprint } from "./failure-detail"
import type { ReflectionLauncher } from "./launcher-identity"

/**
 * A trailing failure streak stops counting once its newest failure is older than this window.
 * Pending completion delivery already expires after 7 days (COMPLETION_MAX_AGE_MS), so a streak
 * whose newest failure is past this bound can no longer change: identities that stopped
 * reflecting must not nag or badge forever off a frozen burst. A fresh failure resumes the count.
 */
export const REFLECTION_HEALTH_STALE_MS = 7 * 24 * 60 * 60_000

/**
 * READ-ONLY derived health. This module must never write: no transcript entries, no notifications,
 * no filesystem mutations. The alerting side effects live in `./health-alert`.
 */
export interface ReflectionHealth {
  readonly streak: number
  readonly allDroppedStreak: number
  readonly allDroppedRunIds?: readonly string[]
  readonly fingerprint: string
  readonly lastFailure?: {
    readonly runId?: string
    readonly reason: string
    readonly detail?: string
    readonly finishedAt: string
    readonly launcher?: ReflectionLauncher
  }
  readonly lastSuccessAt?: string
  /** Newest completion of any outcome, so status surfaces can report the last run that finished. */
  readonly lastOutcome?: {
    readonly runId: string
    readonly outcome: ReflectionOutcome
    readonly reason?: string
    readonly finishedAt: string
  }
  readonly counts: {
    readonly merged: number
    readonly no_changes: number
    readonly failed: number
    readonly timed_out: number
  }
  readonly pendingCount: number
  readonly recentFailureFingerprints: readonly string[]
  readonly streakSinceISO?: string
  readonly streakRunIds?: readonly string[]
  readonly streakRuntimes?: readonly string[]
}

export type HealthRecord = {
  readonly runId?: string
  readonly outcome: ReflectionOutcome
  readonly droppedCount: number
  readonly reason?: string
  readonly detail?: string
  readonly finishedAt: string
  readonly pending: boolean
  readonly launcher?: ReflectionLauncher
}

type CachedRecord = { readonly version?: string; readonly record?: HealthRecord }

/**
 * Parsed records per completions directory. Retention keeps 30 days of them and status surfaces read them on every
 * answer, so only a new or rewritten file is parsed. Writers replace the whole file, which changes its inode. A read is
 * stored when it starts: a session start scans the directory from several places at once, and they share one parse.
 */
const recordsByDir = new Map<string, ReadonlyMap<string, Promise<CachedRecord>>>()

/** Every readable completion record, unordered; none when the directory cannot be listed. */
export async function readHealthRecords(completionsDir: string): Promise<HealthRecord[]> {
  const names = (await readdir(completionsDir).catch(() => [])).filter((name) => name.endsWith(".json"))
  return (await readCachedRecords(completionsDir, names)).flatMap(({ record }) => record ?? [])
}

/** The records in the order of `names`; a file this module cannot read as a record has none. */
export async function readCachedRecords(
  completionsDir: string,
  names: readonly string[],
): Promise<readonly CachedRecord[]> {
  const known = recordsByDir.get(completionsDir)
  const current = new Map(
    names.map((name) => [name, readCachedRecord(join(completionsDir, name), known?.get(name))] as const),
  )
  recordsByDir.set(completionsDir, current)
  return Promise.all(current.values())
}

async function readCachedRecord(path: string, earlier: Promise<CachedRecord> | undefined): Promise<CachedRecord> {
  // Taken before the read: a record replaced in between is stored under the old version and read again next time.
  const file = await stat(path, { bigint: true }).catch(() => undefined)
  const version = file && `${file.ino}:${file.mtimeNs}:${file.ctimeNs}`
  const known = await earlier
  // A record that could not be read is never reused, so a passing read error does not hide it for good.
  return known?.record && known.version === version ? known : { version, record: await readHealthRecord(path) }
}

export async function readReflectionHealth(
  completionsDir: string,
  options: {
    readonly limit?: number
    readonly now?: number
    readonly includeStreakRunIds?: boolean
  } = {},
): Promise<ReflectionHealth> {
  const records = (await readHealthRecords(completionsDir)).filter(
    (record) => record.reason !== "stale_dream" && record.reason !== "reflection_off",
  )
  records.sort((left, right) => Date.parse(right.finishedAt) - Date.parse(left.finishedAt))
  const bounded = records.slice(0, Math.max(0, options.limit ?? 100))
  const counts = { merged: 0, no_changes: 0, failed: 0, timed_out: 0 }
  for (const record of bounded) {
    if (record.outcome in counts) counts[record.outcome as keyof typeof counts] += 1
  }

  const failuresBeforeSuccess: HealthRecord[] = []
  for (const record of bounded) {
    if (isSuccess(record)) break
    if (record.outcome === "failed") failuresBeforeSuccess.push(record)
  }
  const now = options.now ?? Date.now()
  const newestFailureAt =
    failuresBeforeSuccess[0] === undefined ? undefined : Date.parse(failuresBeforeSuccess[0].finishedAt)
  const stale =
    newestFailureAt !== undefined &&
    Number.isFinite(newestFailureAt) &&
    now - newestFailureAt > REFLECTION_HEALTH_STALE_MS
  const recent = (stale ? [] : failuresBeforeSuccess.slice(0, 3)).map(fingerprintOf)
  const dominant = dominantFingerprint(recent)
  const lastFailure = bounded.find((record) => record.outcome === "failed")
  const lastSuccess = bounded.find(isSuccess)
  const streakSinceISO = stale ? undefined : failuresBeforeSuccess.at(-1)?.finishedAt
  const streakRunIds = failuresBeforeSuccess.flatMap((record) => (record.runId === undefined ? [] : [record.runId]))
  const streakRuntimes = [
    ...new Set(
      failuresBeforeSuccess.flatMap((record) => (record.launcher === undefined ? [] : [record.launcher.runtime])),
    ),
  ]
  const newest = bounded[0]
  const allDropped: HealthRecord[] = []
  if (newest !== undefined && now - Date.parse(newest.finishedAt) <= REFLECTION_HEALTH_STALE_MS) {
    for (const record of bounded) {
      if (!isAllDropped(record)) break
      allDropped.push(record)
    }
  }

  return {
    streak: stale ? 0 : failuresBeforeSuccess.length,
    allDroppedStreak: allDropped.length,
    ...(options.includeStreakRunIds === true
      ? { allDroppedRunIds: allDropped.flatMap((record) => (record.runId === undefined ? [] : [record.runId])) }
      : {}),
    fingerprint: dominant,
    ...(lastFailure === undefined
      ? {}
      : {
          lastFailure: {
            ...(lastFailure.runId === undefined ? {} : { runId: lastFailure.runId }),
            reason: lastFailure.reason ?? "failed",
            ...(lastFailure.detail === undefined ? {} : { detail: lastFailure.detail }),
            finishedAt: lastFailure.finishedAt,
            ...(lastFailure.launcher === undefined ? {} : { launcher: lastFailure.launcher }),
          },
        }),
    ...(lastSuccess === undefined ? {} : { lastSuccessAt: lastSuccess.finishedAt }),
    ...(newest === undefined
      ? {}
      : {
          lastOutcome: {
            runId: newest.runId ?? "",
            outcome: newest.outcome,
            ...(newest.reason === undefined ? {} : { reason: newest.reason }),
            finishedAt: newest.finishedAt,
          },
        }),
    counts,
    pendingCount: bounded.filter((record) => record.pending).length,
    recentFailureFingerprints: recent,
    ...(streakSinceISO === undefined ? {} : { streakSinceISO }),
    ...(options.includeStreakRunIds === true ? { streakRunIds } : {}),
    ...(streakRuntimes.length === 0 ? {} : { streakRuntimes }),
  }
}

function isAllDropped(record: HealthRecord): boolean {
  return record.outcome === "no_changes" && record.droppedCount > 0
}

function isSuccess(record: HealthRecord): boolean {
  return record.outcome === "merged" || (record.outcome === "no_changes" && !isAllDropped(record))
}

function fingerprintOf(record: HealthRecord): string {
  return failureFingerprint(record.reason, record.detail)
}

function dominantFingerprint(fingerprints: readonly string[]): string {
  const counts = new Map<string, number>()
  for (const fingerprint of fingerprints) counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1)
  return [...counts].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0]?.[0] ?? ""
}

async function readHealthRecord(path: string): Promise<HealthRecord | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"))
    if (!isRecord(parsed) || typeof parsed.finishedAt !== "string" || !isOutcome(parsed.outcome)) return undefined
    const delivery = isRecord(parsed.delivery) ? parsed.delivery : undefined
    return {
      ...(typeof parsed.runId === "string" ? { runId: parsed.runId } : {}),
      outcome: parsed.outcome,
      droppedCount: Number.isSafeInteger(parsed.droppedCount) ? Number(parsed.droppedCount) : 0,
      ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
      ...(typeof parsed.detail === "string" ? { detail: parsed.detail } : {}),
      finishedAt: parsed.finishedAt,
      pending: delivery?.status === "pending",
      ...(isReflectionLauncher(parsed.launcher) ? { launcher: parsed.launcher } : {}),
    }
  } catch {
    return undefined
  }
}

function isOutcome(value: unknown): value is ReflectionOutcome {
  return (
    value === "merged" ||
    value === "no_changes" ||
    value === "parent_dirty" ||
    value === "merge_conflict" ||
    value === "dirty_uncommitted" ||
    value === "failed" ||
    value === "timed_out"
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isReflectionLauncher(value: unknown): value is ReflectionLauncher {
  if (
    !isRecord(value) ||
    typeof value.runtime !== "string" ||
    typeof value.execPath !== "string" ||
    !Number.isInteger(value.pid) ||
    Number(value.pid) <= 0
  )
    return false
  return value.sessionId === undefined || typeof value.sessionId === "string"
}
