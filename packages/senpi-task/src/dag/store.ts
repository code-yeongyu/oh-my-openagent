// allow: SIZE_OK - crash-safe DAG persistence is kept in one module so WAL, checkpoint, lock, and GC invariants share one filesystem boundary.
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import { defaultSignaller } from "../lifecycle/context"
import { resolveStateDir } from "../store/state-dir"
import { recordedLeaseHolder } from "./run-lease"
import type { DagRunRecordV1 } from "./manager"
import {
  DAG_SETTINGS_DEFAULTS,
  isSafeDagPathSegment,
  type DagEventLane,
  type DagRunEvent,
  type DagRunId,
  type DagSettings,
  isTerminalDagRunStatus,
} from "./types"
import type { DagRunEventType } from "./events"
import {
  decodePausedNodes,
  decodePausedTransition,
  encodePausedNodes,
  encodePausedTransition,
} from "./paused-node-encoding"

const SCHEMA_VERSION = 1
const LOCK_RETRY_MS = 10
// How long ONE live holder may keep a DAG lock before a waiter gives up. Holders run a few fsynced writes, which on a
// starved host stall for seconds while the holder is still live and progressing; a 1 s bound turned that into a failed
// dag start ("Timed out acquiring DAG lock") for the losing side of a same-key race (#9306, #14095). A live holder past
// 30 s is stuck, not slow; a dead one is reclaimed at once regardless of this bound.
const LOCK_WAIT_TIMEOUT_MS = 30_000
const WINDOWS_CLEANUP_RETRIES = 8
const WINDOWS_CLEANUP_RETRY_MS = 5
const READ_BUFFER_BYTES = 64 * 1024
const sleeper = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

export type DagStoreConfig = {
  readonly project_dir: string
  readonly task?: {
    readonly state_dir?: string
    readonly dag?: Partial<DagSettings>
  }
}

export type DagStoreDiagnostic =
  | {
      readonly kind: "event_log_recovered"
      readonly runId: DagRunId
      readonly path: string
      readonly message: string
      readonly at: string
    }
  | {
      readonly kind: "journal_corrupt"
      readonly runId?: DagRunId
      readonly path: string
      readonly message: string
      readonly at: string
    }

export type DagEventReadOptions = {
  readonly limit: number
  readonly lane?: DagEventLane
  readonly types?: readonly DagRunEventType[]
  readonly throughSeq?: number
}

export type DagEventPage = {
  readonly events: readonly DagRunEvent[]
  readonly nextSinceSeq: number
  readonly headSeq: number
  readonly hasMore: boolean
}

export type DagKeyRecord = {
  readonly schemaVersion: 1
  readonly parentSessionId: string
  readonly runKey: string
  readonly runId: DagRunId
  readonly definitionFingerprint?: string
}

export type DagStorePaths = {
  readonly root: string
  readonly keys: string
  readonly runs: string
  readonly events: string
  readonly results: string
  readonly locks: string
  readonly key: (parentSessionId: string, runKey: string) => string
  readonly run: (runId: DagRunId) => string
  readonly event: (runId: DagRunId) => string
  readonly result: (runId: DagRunId, nodeId: string) => string
  readonly runLock: (runId: DagRunId) => string
  readonly journalLock: (runId: DagRunId) => string
  readonly runCoordinationLock: (runId: DagRunId) => string
  readonly keyLock: (parentSessionId: string, runKey: string) => string
  readonly taskOwnerLock: (taskOwner: string) => string
  readonly sessionRunsLock: (parentSessionId: string) => string
}

export type DagFileStore = {
  readonly stateDir: string
  readonly paths: DagStorePaths
  readonly diagnostics: () => readonly DagStoreDiagnostic[]
  readonly appendEvent: (event: DagRunEvent) => void
  readonly readEvents: (runId: DagRunId, sinceSeqExclusive: number, options: DagEventReadOptions) => DagEventPage
  readonly writeCheckpoint: (runId: DagRunId, checkpoint: object) => void
  readonly readCheckpoint: <T extends object>(runId: DagRunId) => T | null
  readonly writeKey: (record: DagKeyRecord) => string
  readonly readKey: (parentSessionId: string, runKey: string) => DagKeyRecord | null
  readonly writeResult: (runId: DagRunId, nodeId: string, result: string) => string
  readonly readResult: (runId: DagRunId, nodeId: string) => string | null
  /** Exclusively acquires the original run lock path. Nested legacy acquisitions are refused. */
  readonly withRunLock: <T>(runId: DagRunId, operation: () => T) => T
  readonly withRunCoordinationLock: <T>(runId: DagRunId, operation: () => T | Promise<T>) => Promise<T>
  readonly withJournalLock: <T>(runId: DagRunId, operation: () => T) => T
  readonly withAsyncJournalLock: <T>(runId: DagRunId, operation: () => T) => T | Promise<T>
  readonly withAsyncJournalAndSessionLock: <T>(
    runId: DagRunId,
    parentSessionId: string,
    operation: () => T,
  ) => Promise<T>
  readonly withKeyLock: <T>(parentSessionId: string, runKey: string, operation: () => T) => T
  readonly withAsyncKeyLock: <T>(parentSessionId: string, runKey: string, operation: () => T | Promise<T>) => Promise<T>
  readonly withTaskOwnerLock: <T>(taskOwner: string, runId: DagRunId, operation: () => T) => T
  /** Runs `operation` under the session capacity lock once `runId` fits under the active-run cap (it is not counted). */
  readonly withSessionRunCapacity: <T>(parentSessionId: string, runId: DagRunId, operation: () => T) => T
  readonly pruneExpired: (now?: number, onFailure?: (runId: DagRunId, error: unknown) => void) => readonly DagRunId[]
}

export class DagJournalCorruptError extends Error {
  readonly diagnostic: DagStoreDiagnostic

  constructor(diagnostic: DagStoreDiagnostic) {
    super(diagnostic.message)
    this.name = "DagJournalCorruptError"
    this.diagnostic = diagnostic
  }
}

type StoreOptions = {
  readonly now?: () => number
  readonly isProcessAlive?: (pid: number) => boolean
  readonly platform?: NodeJS.Platform
  readonly hasLiveChildren?: (record: DagRunRecordV1) => boolean
  // Ordering-focused tests can disable fsync without bypassing real filesystem writes.
  readonly fsync?: boolean
}

function expired(checkpoint: DagRunRecordV1 | null, cutoff: number): checkpoint is DagRunRecordV1 {
  if (checkpoint === null || !isTerminalDagRunStatus(checkpoint.status)) return false
  const at = checkpoint.completedAt ?? checkpoint.updatedAt
  return at !== undefined && Date.parse(at) <= cutoff
}

export function dagKeyHash(parentSessionId: string, runKey: string): string {
  return sha256(`${parentSessionId}\0${runKey}`)
}

// The state directory can vanish under a live session (git clean, rm -rf .omo, worktree teardown).
// Every listing reads a missing directory as empty: it holds no runs, and the next write recreates it.
// Only a present-but-unreadable directory is an error worth raising.
export function readDagDirectory(directory: string): readonly fs.Dirent[] {
  try {
    return fs.readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if (hasCode(error, "ENOENT")) return []
    throw error
  }
}

export function createDagFileStore(config: DagStoreConfig, options: StoreOptions = {}): DagFileStore {
  const stateDir = resolveStateDir(config)
  const paths = createDagStorePaths(stateDir)
  const diagnosticLog: DagStoreDiagnostic[] = []
  const recoveredPaths = new Set<string>()
  const now = options.now ?? Date.now
  const isProcessAlive = options.isProcessAlive ?? defaultSignaller.isAlive
  const platform = options.platform ?? process.platform
  const fsyncWrites = options.fsync ?? true
  const maxRunsPerSession = config.task?.dag?.max_runs_per_session ?? DAG_SETTINGS_DEFAULTS.max_runs_per_session
  const retentionDays = config.task?.dag?.retention_days ?? DAG_SETTINGS_DEFAULTS.retention_days

  inspectExistingEventLogs(paths, diagnosticLog, recoveredPaths, now)

  const heldJournalLocks = new Set<DagRunId>()
  const heldSessionLocks = new Set<string>()
  const withHeldJournalLock = <T>(runId: DagRunId, operation: () => T): T => {
    heldJournalLocks.add(runId)
    try {
      return operation()
    } finally {
      heldJournalLocks.delete(runId)
    }
  }

  const store: DagFileStore = {
    stateDir,
    paths,
    diagnostics: () => [...diagnosticLog],
    appendEvent(event) {
      assertSafeSegment(event.runId, "run id")
      assertSupportedSchema(event, paths.event(event.runId), event.runId, now)
      const path = paths.event(event.runId)
      const expectedSeq = eventLogTailSeq(path, event.runId, now) + 1
      if (!Number.isSafeInteger(event.seq) || event.seq !== expectedSeq) {
        throw new Error(`DAG event seq must be strictly increasing: expected ${expectedSeq}, received ${event.seq}`)
      }
      fs.mkdirSync(dirname(path), { recursive: true })
      const fd = fs.openSync(path, "a")
      try {
        fs.writeSync(fd, `${JSON.stringify(encodePausedTransition(event))}\n`)
        if (fsyncWrites) fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
    },
    readEvents(runId, sinceSeqExclusive, readOptions) {
      assertSafeSegment(runId, "run id")
      if (!Number.isInteger(readOptions.limit) || readOptions.limit <= 0) {
        throw new Error("event page limit must be a positive integer")
      }
      const path = paths.event(runId)
      if (!fs.existsSync(path)) {
        return { events: [], nextSinceSeq: sinceSeqExclusive, headSeq: 0, hasMore: false }
      }
      inspectEventLog(path, runId, diagnosticLog, recoveredPaths, now)
      const wantedTypes = readOptions.types === undefined ? undefined : new Set(readOptions.types)
      const events: DagRunEvent[] = []
      let headSeq = 0
      let hasMore = false
      forEachJsonLine(path, (value) => {
        const event = parseEvent(value, path, runId, now)
        headSeq = Math.max(headSeq, event.seq)
        if (event.seq <= sinceSeqExclusive) return
        if (readOptions.throughSeq !== undefined && event.seq > readOptions.throughSeq) return
        if (readOptions.lane !== undefined && event.lane !== readOptions.lane) return
        if (wantedTypes !== undefined && !wantedTypes.has(event.type)) return
        if (events.length < readOptions.limit) events.push(event)
        else hasMore = true
      })
      return {
        events,
        nextSinceSeq: events.at(-1)?.seq ?? sinceSeqExclusive,
        headSeq,
        hasMore,
      }
    },
    writeCheckpoint(runId, checkpoint) {
      assertSafeSegment(runId, "run id")
      assertSupportedSchema(checkpoint, paths.run(runId), runId, now)
      writeCheckpointWithinSessionLimit(
        paths,
        runId,
        encodePausedNodes(checkpoint),
        maxRunsPerSession,
        platform,
        fsyncWrites,
        isProcessAlive,
        now,
        heldSessionLocks,
      )
    },
    readCheckpoint<T extends object>(runId: DagRunId): T | null {
      assertSafeSegment(runId, "run id")
      const path = paths.run(runId)
      const value = readJsonFile(path, runId, now)
      if (value === null) return null
      assertSupportedSchema(value, path, runId, now)
      return decodePausedNodes(value as T)
    },
    writeKey(record) {
      assertSupportedSchema(record, paths.key(record.parentSessionId, record.runKey), record.runId, now)
      const path = paths.key(record.parentSessionId, record.runKey)
      writeJsonAtomic(path, record, platform, fsyncWrites)
      return path
    },
    readKey(parentSessionId, runKey) {
      const path = paths.key(parentSessionId, runKey)
      const value = readJsonFile(path)
      if (value === null) return null
      const runId = readOptionalString(value, "runId") as DagRunId | undefined
      assertSupportedSchema(value, path, runId, now)
      return value as DagKeyRecord
    },
    writeResult(runId, nodeId, result) {
      assertSafeSegment(runId, "run id")
      assertSafeSegment(nodeId, "node id")
      const path = paths.result(runId, nodeId)
      writeFileAtomic(path, result, platform, fsyncWrites)
      return path
    },
    readResult(runId, nodeId) {
      assertSafeSegment(runId, "run id")
      assertSafeSegment(nodeId, "node id")
      try {
        return fs.readFileSync(paths.result(runId, nodeId), "utf8")
      } catch (error) {
        if (hasCode(error, "ENOENT")) return null
        throw error
      }
    },
    withRunLock(runId, operation) {
      if (heldJournalLocks.has(runId)) throw new Error(`Timed out acquiring DAG lock: ${paths.runLock(runId)}`)
      return store.withJournalLock(runId, operation)
    },
    withRunCoordinationLock(runId, operation) {
      assertSafeSegment(runId, "run id")
      return withAsyncLock(paths.runCoordinationLock(runId), runId, operation, isProcessAlive, now, fsyncWrites)
    },
    withJournalLock(runId, operation) {
      assertSafeSegment(runId, "run id")
      if (heldJournalLocks.has(runId)) return operation()
      return withLock(
        paths.journalLock(runId),
        runId,
        () => withHeldJournalLock(runId, operation),
        isProcessAlive,
        now,
        fsyncWrites,
      )
    },
    withAsyncJournalLock(runId, operation) {
      assertSafeSegment(runId, "run id")
      if (heldJournalLocks.has(runId)) return operation()
      return withDeferredLock(
        paths.journalLock(runId),
        runId,
        () => withHeldJournalLock(runId, operation),
        isProcessAlive,
        now,
        fsyncWrites,
      )
    },
    withAsyncJournalAndSessionLock(runId, parentSessionId, operation) {
      assertSafeSegment(runId, "run id")
      // Use the same journal-before-capacity order as replay of a missing checkpoint.
      return withAsyncLock(
        paths.journalLock(runId),
        runId,
        () =>
          withAsyncLock(
            paths.sessionRunsLock(parentSessionId),
            undefined,
            () =>
              withHeldJournalLock(runId, () => {
                heldSessionLocks.add(parentSessionId)
                try {
                  return operation()
                } finally {
                  heldSessionLocks.delete(parentSessionId)
                }
              }),
            isProcessAlive,
            now,
            fsyncWrites,
          ),
        isProcessAlive,
        now,
        fsyncWrites,
      )
    },
    withKeyLock: (parentSessionId, runKey, operation) =>
      withLock(paths.keyLock(parentSessionId, runKey), undefined, operation, isProcessAlive, now, fsyncWrites),
    withAsyncKeyLock: (parentSessionId, runKey, operation) =>
      withAsyncLock(paths.keyLock(parentSessionId, runKey), undefined, operation, isProcessAlive, now, fsyncWrites),
    withTaskOwnerLock: (taskOwner, runId, operation) =>
      withLock(paths.taskOwnerLock(taskOwner), runId, operation, isProcessAlive, now, fsyncWrites),
    withSessionRunCapacity(parentSessionId, runId, operation) {
      const checkCapacity = () => {
        assertSessionRunCapacity(paths, parentSessionId, runId, maxRunsPerSession, now)
        return operation()
      }
      if (heldSessionLocks.has(parentSessionId)) return checkCapacity()
      return withLock(
        paths.sessionRunsLock(parentSessionId),
        undefined,
        checkCapacity,
        isProcessAlive,
        now,
        fsyncWrites,
      )
    },
    pruneExpired(pruneNow = now(), onFailure = (id, error) => console.warn(`DAG retention failed for ${id}`, error)) {
      const cutoff = pruneNow - retentionDays * 24 * 60 * 60 * 1000
      const pruned: DagRunId[] = []
      // The key and lock directories are indexed ONCE. Re-reading them per expired run made the
      // sweep quadratic: 526 expired runs against 711 keys cost 4.6s, against 0.5s indexed.
      const artifacts = indexRunArtifacts(paths)
      for (const entry of readDagDirectory(paths.runs)) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue
        const runId = entry.name.slice(0, -5) as DagRunId
        try {
          if (!expired(store.readCheckpoint<DagRunRecordV1>(runId), cutoff)) continue
          const tryLocked = (path: string, operation: () => boolean) =>
            withLock(path, runId, operation, isProcessAlive, now, fsyncWrites, () => false)
          const reclaimed = tryLocked(paths.runLock(runId), () => {
            const fresh = store.readCheckpoint<DagRunRecordV1>(runId)
            if (!expired(fresh, cutoff)) return false
            const holder = recordedLeaseHolder(fresh)
            // Unlike re-entry, GC cannot take over even our own lease. Without a task manager
            // the store cannot prove a scheduled/running child on a legacy checkpoint has ended.
            if (holder !== undefined && (holder === process.pid || isProcessAlive(holder))) return false
            if (
              options.hasLiveChildren?.(fresh) ??
              fresh.nodes?.some((node) => node.state === "running" || node.state === "scheduled")
            )
              return false
            return pruneRunArtifacts(paths, runId, artifacts, tryLocked)
          })
          if (reclaimed) pruned.push(runId)
        } catch (error) {
          onFailure(runId, error)
        }
      }
      return pruned
    },
  }
  return store
}

// Exported for the in-memory store (#11621): a test double with its own copy of the layout drifted from
// this one (no result-path containment, raw task-owner lock names), so both build paths here.
export function createDagStorePaths(stateDir: string): DagStorePaths {
  const root = join(stateDir, "dag")
  const keys = join(root, "keys")
  const runs = join(root, "runs")
  const events = join(root, "events")
  const results = join(root, "results")
  const locks = join(root, "locks")
  return {
    root,
    keys,
    runs,
    events,
    results,
    locks,
    key: (parentSessionId, runKey) => join(keys, `${dagKeyHash(parentSessionId, runKey)}.json`),
    run: (runId) => join(runs, `${runId}.json`),
    event: (runId) => join(events, `${runId}.jsonl`),
    // A node id becomes one path segment under the run's results directory. The store's own gate is
    // the containment check below: it is structural, so a caller that bypasses
    // writeResult/readResult (results.ts, scheduler.ts) cannot escape even if the shared deny-list is
    // later weakened. The deny-list still runs after it for the hazards containment does not cover
    // (a NUL byte, ":" alternate-data-stream), so the two layers are not one rule applied twice.
    result: (runId, nodeId) => {
      assertSafeSegment(runId, "run id")
      const runDir = join(results, runId)
      const outputPath = join(runDir, `${nodeId}.txt`)
      const fromRunDir = relative(runDir, resolve(outputPath))
      // An escape is ".." itself, or ".." followed by a separator; a plain "..name" is an ordinary
      // filename (id "..." yields "....txt") and must stay allowed.
      if (isAbsolute(fromRunDir) || fromRunDir === ".." || fromRunDir.startsWith(`..${sep}`)) {
        throw new Error(`Unsafe dag result path: node id "${nodeId}" escapes the run results directory`)
      }
      assertSafeSegment(nodeId, "node id")
      return outputPath
    },
    runLock: (runId) => join(locks, `${runId}.lock`),
    runCoordinationLock: (runId) => join(locks, `run-${sha256(runId)}.lock`),
    // Older hosts take this name for WAL and checkpoint writes too.
    journalLock: (runId) => join(locks, `${runId}.lock`),
    keyLock: (parentSessionId, runKey) => join(locks, `key-${dagKeyHash(parentSessionId, runKey)}.lock`),
    taskOwnerLock: (taskOwner) => join(locks, `task-owner-${sha256(taskOwner)}.lock`),
    sessionRunsLock: (parentSessionId) => join(locks, `session-runs-${sha256(parentSessionId)}.lock`),
  }
}

function writeCheckpointWithinSessionLimit(
  paths: DagStorePaths,
  runId: DagRunId,
  checkpoint: object,
  maxRunsPerSession: number,
  platform: NodeJS.Platform,
  fsyncWrites: boolean,
  isProcessAlive: (pid: number) => boolean,
  now: () => number,
  heldSessionLocks: ReadonlySet<string>,
): void {
  const path = paths.run(runId)
  const parentSessionId = readOptionalString(checkpoint, "parentSessionId")
  if (parentSessionId === undefined || fs.existsSync(path)) {
    writeJsonAtomic(path, checkpoint, platform, fsyncWrites)
    return
  }
  const verifyCapacityAndWrite = (): void => {
    if (!fs.existsSync(path)) {
      try {
        assertSessionRunCapacity(paths, parentSessionId, runId, maxRunsPerSession, now)
      } catch (error) {
        fs.rmSync(join(paths.root, "skills", `${runId}.json`), { force: true })
        throw error
      }
    }
    writeJsonAtomic(path, checkpoint, platform, fsyncWrites)
  }
  if (heldSessionLocks.has(parentSessionId)) return verifyCapacityAndWrite()
  withLock(paths.sessionRunsLock(parentSessionId), undefined, verifyCapacityAndWrite, isProcessAlive, now, fsyncWrites)
}

// Only runs that can still hold a scheduler count: a finished run waits for retention, not a slot.
// Call with the session capacity lock held; `runId` itself is never counted.
function assertSessionRunCapacity(
  paths: DagStorePaths,
  parentSessionId: string,
  runId: DagRunId,
  maxRunsPerSession: number,
  now: () => number,
): void {
  let active = 0
  for (const entry of readDagDirectory(paths.runs)) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue
    const existingRunId = entry.name.slice(0, -5) as DagRunId
    if (existingRunId === runId) continue
    const existingPath = join(paths.runs, entry.name)
    const existing = readJsonFile(existingPath, existingRunId, now)
    if (existing === null) continue
    assertSupportedSchema(existing, existingPath, existingRunId, now)
    if (readOptionalString(existing, "parentSessionId") !== parentSessionId) continue
    if (isTerminalDagRunStatus(readOptionalString(existing, "status"))) continue
    active += 1
  }
  if (active < maxRunsPerSession) return
  const runs = active === 1 ? "1 run is" : `${active} runs are`
  throw new Error(
    `DAG session run limit reached: ${runs} active in this session (limit ${maxRunsPerSession}); wait for one to finish, cancel one, or raise task.dag.max_runs_per_session`,
  )
}

function writeJsonAtomic(path: string, value: object, platform: NodeJS.Platform, fsyncWrites: boolean): void {
  writeFileAtomic(path, JSON.stringify(value), platform, fsyncWrites)
}

function writeFileAtomic(path: string, content: string, platform: NodeJS.Platform, fsyncWrites: boolean): void {
  fs.mkdirSync(dirname(path), { recursive: true })
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  let fd: number | undefined
  try {
    fd = fs.openSync(tmpPath, "wx")
    fs.writeSync(fd, content)
    if (fsyncWrites) fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tmpPath, path)
    if (fsyncWrites) fsyncParentDirectoryAfterRename(path, platform)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    fs.rmSync(tmpPath, { force: true })
  }
}

function fsyncParentDirectoryAfterRename(path: string, platform: NodeJS.Platform): void {
  // Directory fsync makes the rename durable on POSIX. Windows rejects fsync on directory handles
  // with EPERM, and its MoveFileEx-backed rename uses different durability semantics.
  if (platform === "win32") return
  const directoryFd = fs.openSync(dirname(path), "r")
  try {
    fs.fsyncSync(directoryFd)
  } finally {
    fs.closeSync(directoryFd)
  }
}

function eventLogTailSeq(path: string, runId: DagRunId, now: () => number): number {
  let tailSeq = 0
  forEachJsonLine(path, (value) => {
    tailSeq = parseEvent(value, path, runId, now).seq
  })
  return tailSeq
}

function inspectExistingEventLogs(
  paths: DagStorePaths,
  diagnostics: DagStoreDiagnostic[],
  recoveredPaths: Set<string>,
  now: () => number,
): void {
  for (const entry of readDagDirectory(paths.events)) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
    const runId = entry.name.slice(0, -6) as DagRunId
    inspectEventLog(join(paths.events, entry.name), runId, diagnostics, recoveredPaths, now)
  }
}

function inspectEventLog(
  path: string,
  runId: DagRunId,
  diagnostics: DagStoreDiagnostic[],
  recoveredPaths: Set<string>,
  now: () => number,
): void {
  let lastCompleteOffset = 0
  let trailing: Buffer = Buffer.alloc(0)
  let hasTrailing = false
  forEachRawLine(path, (line, endOffset, complete) => {
    if (!complete) {
      trailing = line
      hasTrailing = true
      return
    }
    parseEventJson(line.toString("utf8"), path, runId, now)
    lastCompleteOffset = endOffset
  })
  if (!hasTrailing || trailing.length === 0) return
  try {
    parseEventJson(trailing.toString("utf8"), path, runId, now)
  } catch (error) {
    if (error instanceof DagJournalCorruptError && error.diagnostic.message.includes("schemaVersion")) throw error
    fs.truncateSync(path, lastCompleteOffset)
    if (!recoveredPaths.has(path)) {
      recoveredPaths.add(path)
      diagnostics.push({
        kind: "event_log_recovered",
        runId,
        path,
        message: "discarded malformed trailing JSONL fragment",
        at: new Date(now()).toISOString(),
      })
    }
  }
}

function forEachJsonLine(path: string, visit: (value: unknown) => void): void {
  forEachRawLine(path, (line, _endOffset, complete) => {
    if (!complete && line.length === 0) return
    visit(parseJson(line.toString("utf8"), path))
  })
}

function forEachRawLine(path: string, visit: (line: Buffer, endOffset: number, complete: boolean) => void): void {
  if (!fs.existsSync(path)) return
  const fd = fs.openSync(path, "r")
  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES)
  let pending: Buffer[] = []
  let offset = 0
  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      let start = 0
      for (let index = 0; index < bytesRead; index += 1) {
        if (buffer[index] !== 10) continue
        pending.push(Buffer.from(buffer.subarray(start, index)))
        offset += index - start + 1
        visit(Buffer.concat(pending), offset, true)
        pending = []
        start = index + 1
      }
      if (start < bytesRead) {
        pending.push(Buffer.from(buffer.subarray(start, bytesRead)))
        offset += bytesRead - start
      }
    }
    if (pending.length > 0) visit(Buffer.concat(pending), offset, false)
  } finally {
    fs.closeSync(fd)
  }
}

function parseEventJson(text: string, path: string, runId: DagRunId, now: () => number): DagRunEvent {
  return parseEvent(parseJson(text, path, runId, now), path, runId, now)
}

function parseEvent(value: unknown, path: string, runId: DagRunId, now: () => number): DagRunEvent {
  assertSupportedSchema(value, path, runId, now)
  if (!isRecord(value) || typeof value.seq !== "number" || typeof value.type !== "string") {
    throw corrupt(path, runId, "invalid DAG event envelope", now)
  }
  return decodePausedTransition(value as DagRunEvent)
}

function parseJson(text: string, path: string, runId?: DagRunId, now: () => number = Date.now): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw corrupt(path, runId, `malformed JSON: ${error instanceof Error ? error.message : String(error)}`, now)
  }
}

function readJsonFile(path: string, runId?: DagRunId, now: () => number = Date.now): unknown | null {
  try {
    return parseJson(fs.readFileSync(path, "utf8"), path, runId, now)
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null
    throw error
  }
}

// Exported for the in-memory store the retry tests journal to (#11621): a test double that skips these
// refusals would pass journal state the file store rejects, so both stores call the SAME validator.
export function assertSupportedSchema(
  value: unknown,
  path: string,
  runId: DagRunId | undefined,
  now: () => number,
): void {
  if (!isRecord(value) || typeof value.schemaVersion !== "number") {
    throw corrupt(path, runId, "missing schemaVersion", now)
  }
  if (value.schemaVersion !== SCHEMA_VERSION) {
    throw corrupt(path, runId, `unsupported schemaVersion ${value.schemaVersion}`, now)
  }
}

function corrupt(
  path: string,
  runId: DagRunId | undefined,
  message: string,
  now: () => number,
): DagJournalCorruptError {
  return new DagJournalCorruptError({
    kind: "journal_corrupt",
    ...(runId === undefined ? {} : { runId }),
    path,
    message,
    at: new Date(now()).toISOString(),
  })
}

function withLock<T>(
  path: string,
  runId: DagRunId | undefined,
  operation: () => T,
  isProcessAlive: (pid: number) => boolean,
  now: () => number,
  fsyncWrites: boolean,
  onBusy?: () => T,
): T {
  const acquisition = acquireLock(path, runId, isProcessAlive, now, fsyncWrites, onBusy !== undefined)
  let attempt = acquisition.next()
  while (!attempt.done) {
    if (onBusy !== undefined) return onBusy()
    Atomics.wait(sleeper, 0, 0, LOCK_RETRY_MS)
    attempt = acquisition.next()
  }
  return runWithOwnedLock(path, attempt.value, operation)
}

async function withAsyncLock<T>(
  path: string,
  runId: DagRunId | undefined,
  operation: () => T | Promise<T>,
  isProcessAlive: (pid: number) => boolean,
  now: () => number,
  fsyncWrites: boolean,
): Promise<T> {
  const acquisition = acquireLock(path, runId, isProcessAlive, now, fsyncWrites)
  let attempt = acquisition.next()
  while (!attempt.done) {
    await delay(LOCK_RETRY_MS)
    attempt = acquisition.next()
  }
  const holder = attempt.value
  try {
    const result = operation()
    return result instanceof Promise ? await result : result
  } finally {
    removeObservedLock(path, holder, () => true)
  }
}

function withDeferredLock<T>(
  path: string,
  runId: DagRunId | undefined,
  operation: () => T,
  isProcessAlive: (pid: number) => boolean,
  now: () => number,
  fsyncWrites: boolean,
): T | Promise<T> {
  const acquisition = acquireLock(path, runId, isProcessAlive, now, fsyncWrites)
  const first = acquisition.next()
  if (first.done) return runWithOwnedLock(path, first.value, operation)
  return waitForLock(path, acquisition, operation)
}

async function waitForLock<T>(
  path: string,
  acquisition: Generator<void, LockHolder, void>,
  operation: () => T,
): Promise<T> {
  for (;;) {
    await delay(LOCK_RETRY_MS)
    const attempt = acquisition.next()
    if (attempt.done) return runWithOwnedLock(path, attempt.value, operation)
  }
}

// Both callers share the same ownership, reclaim, and per-holder deadline rules. A yield means
// genuine contention; the caller chooses how to wait before retrying the on-disk lock.
function* acquireLock(
  path: string,
  runId: DagRunId | undefined,
  isProcessAlive: (pid: number) => boolean,
  now: () => number,
  fsyncWrites: boolean,
  skipIfBusy = false,
): Generator<void, LockHolder, void> {
  assertSafeSegment(basename(path), "lock name")
  // LOCK_WAIT_TIMEOUT_MS bounds how long we sit behind ONE unchanged holder, not wall clock: a holder
  // that changes or vanishes is the system making progress, our own reclaim I/O on a slow host is
  // work, not waiting, and clearing a crashed reclaimer's stale sentinel is a state transition of
  // the same class. Charging any of those to the deadline made a free lock look like a timeout.
  let stalledSince = now()
  let stalledBehind: LockHolder | undefined
  for (;;) {
    const content = JSON.stringify({
      hostPid: process.pid,
      runId,
      token: randomUUID(),
      createdAt: new Date(now()).toISOString(),
    })
    if (tryCreateLock(path, content, fsyncWrites)) {
      return { pid: process.pid, content }
    }
    const observedHolder = readLockHolder(path)
    if (observedHolder === undefined) {
      if (skipIfBusy) yield
      continue
    }
    if (stalledBehind === undefined || !sameLockHolder(stalledBehind, observedHolder)) {
      stalledBehind = observedHolder
      stalledSince = now()
    }
    if (observedHolder.pid === undefined || !isProcessAlive(observedHolder.pid)) {
      const outcome = reclaimObservedLock(path, observedHolder, isProcessAlive, runId, now, fsyncWrites)
      if (outcome.kind === "acquired") return outcome.holder
      if (outcome.kind === "holder_changed" && !skipIfBusy) continue
      if (outcome.kind === "reclaim_busy" && outcome.clearedStaleMutex) stalledSince = now()
    }
    if (!skipIfBusy && now() - stalledSince >= LOCK_WAIT_TIMEOUT_MS) {
      throw new Error(`Timed out acquiring DAG lock: ${path}`)
    }
    yield
  }
}

function runWithOwnedLock<T>(path: string, holder: LockHolder, operation: () => T): T {
  try {
    return operation()
  } finally {
    removeObservedLock(path, holder, () => true)
  }
}

type LockHolder = {
  readonly pid: number | undefined
  readonly content: string
}

function readLockHolder(path: string): LockHolder | undefined {
  try {
    const content = fs.readFileSync(path, "utf8")
    try {
      const value = JSON.parse(content) as unknown
      if (isRecord(value) && typeof value.hostPid === "number") return { pid: value.hostPid, content }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    const firstLine = content.split("\n", 1)[0]
    const pid = Number(firstLine)
    return { pid: Number.isInteger(pid) && pid > 0 ? pid : undefined, content }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined
    throw error
  }
}

function sameLockHolder(left: LockHolder | undefined, right: LockHolder | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.pid === right.pid && left.content === right.content
}

// Windows can refuse hard links outright (EPERM/EACCES on NTFS ACLs, ReFS, and network shares)
// even though the target is vacant. Publishing the lock exclusively with "wx" is equally atomic:
// the OS rejects the second creator with EEXIST, which is the contention answer callers expect.
function publishLockExclusively(path: string, content: string, fsyncWrites: boolean): boolean {
  let fd: number | undefined
  try {
    fd = fs.openSync(path, "wx")
    fs.writeSync(fd, content)
    if (fsyncWrites) fs.fsyncSync(fd)
    return true
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false
    throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function tryCreateLock(path: string, content: string, fsyncWrites: boolean, recreateMissingDirectory = true): boolean {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  let fd: number | undefined
  try {
    fd = fs.openSync(temporaryPath, "wx")
    fs.writeSync(fd, content)
    if (fsyncWrites) fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.linkSync(temporaryPath, path)
    return true
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false
    if (hasCode(error, "ENOENT") && recreateMissingDirectory) {
      // The locks directory vanished under a live session: recreate it and retry exactly once, so a
      // directory that keeps disappearing still surfaces as the ENOENT it is.
      fs.mkdirSync(dirname(path), { recursive: true })
      return tryCreateLock(path, content, fsyncWrites, false)
    }
    if (hasCode(error, "EPERM") || hasCode(error, "EACCES")) {
      return publishLockExclusively(path, content, fsyncWrites)
    }
    throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    fs.rmSync(temporaryPath, { force: true })
  }
}

/**
 * Why a dead-holder reclaim did not hand us the lock. `reclaim_busy`: a live peer holds the reclaim
 * mutex, so we are genuinely waiting on it; `clearedStaleMutex` marks that the pass did clear a
 * crashed reclaimer's stale sentinel - a filesystem state transition the caller must treat as
 * progress, not contention. `holder_changed`: the canonical lock was released or taken by someone
 * else while we worked, so the next attempt should start over immediately.
 */
type ReclaimOutcome =
  | { readonly kind: "acquired"; readonly holder: LockHolder }
  | { readonly kind: "reclaim_busy"; readonly clearedStaleMutex: boolean }
  | { readonly kind: "holder_changed" }

function reclaimObservedLock(
  path: string,
  observedHolder: LockHolder,
  isProcessAlive: (pid: number) => boolean,
  runId: DagRunId | undefined,
  now: () => number,
  fsyncWrites: boolean,
): ReclaimOutcome {
  const reclaimPath = `${path}.reclaim`
  const reclaimMutex = tryAcquireReclaimMutex(reclaimPath, isProcessAlive, now, fsyncWrites)
  if (reclaimMutex.holder === undefined) {
    return { kind: "reclaim_busy", clearedStaleMutex: reclaimMutex.clearedStaleMutex }
  }
  const content = JSON.stringify({
    hostPid: process.pid,
    runId,
    token: randomUUID(),
    createdAt: new Date(now()).toISOString(),
  })
  const successorPath = `${path}.${process.pid}.${randomUUID()}.successor`
  let fd: number | undefined
  try {
    fd = fs.openSync(successorPath, "wx")
    fs.writeSync(fd, content)
    if (fsyncWrites) fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    const currentHolder = readLockHolder(path)
    if (
      currentHolder === undefined ||
      !sameLockHolder(observedHolder, currentHolder) ||
      (currentHolder.pid !== undefined && isProcessAlive(currentHolder.pid))
    ) {
      return { kind: "holder_changed" }
    }
    fs.renameSync(successorPath, path)
    return { kind: "acquired", holder: { pid: process.pid, content } }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    fs.rmSync(successorPath, { force: true })
    removeObservedLock(reclaimPath, reclaimMutex.holder, () => true)
  }
}

type ReclaimMutexState = {
  readonly holder: LockHolder | undefined
  readonly clearedStaleMutex: boolean
}

function tryAcquireReclaimMutex(
  path: string,
  isProcessAlive: (pid: number) => boolean,
  now: () => number,
  fsyncWrites: boolean,
): ReclaimMutexState {
  const content = JSON.stringify({
    hostPid: process.pid,
    token: randomUUID(),
    createdAt: new Date(now()).toISOString(),
  })
  if (tryCreateLock(path, content, fsyncWrites)) {
    return { holder: { pid: process.pid, content }, clearedStaleMutex: false }
  }
  const observedHolder = readLockHolder(path)
  if (observedHolder === undefined || (observedHolder.pid !== undefined && isProcessAlive(observedHolder.pid))) {
    return { holder: undefined, clearedStaleMutex: false }
  }
  const clearedStaleMutex = removeObservedLock(
    path,
    observedHolder,
    (movedHolder) => movedHolder === undefined || movedHolder.pid === undefined || !isProcessAlive(movedHolder.pid),
  )
  if (!clearedStaleMutex) return { holder: undefined, clearedStaleMutex: false }
  // The crashed reclaimer's sentinel is gone: that is a state transition, not contention, so retry
  // the publication once in place instead of handing a wasted poll back to the waiter.
  if (tryCreateLock(path, content, fsyncWrites)) {
    return { holder: { pid: process.pid, content }, clearedStaleMutex: true }
  }
  return { holder: undefined, clearedStaleMutex: true }
}

function removeObservedLock(
  path: string,
  observedHolder: LockHolder | undefined,
  canRemove: (movedHolder: LockHolder | undefined) => boolean,
): boolean {
  if (!sameLockHolder(observedHolder, readLockHolder(path))) return false
  const quarantinePath = `${path}.${process.pid}.${randomUUID()}.stale`
  if (!quarantineStaleLock(path, quarantinePath)) return false
  const movedHolder = readLockHolder(quarantinePath)
  if (!sameLockHolder(observedHolder, movedHolder) || !canRemove(movedHolder)) {
    restoreQuarantinedLock(path, quarantinePath)
    return false
  }
  removeWindowsContendedFile(quarantinePath)
  return true
}

// Windows may keep a just-closed lock handle briefly. The lock is already exclusively owned by
// this process at this point; retry only this cleanup, rather than turning a successful start into
// a failure (POSIX unlink does not have this sharing violation).
function removeWindowsContendedFile(path: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.rmSync(path, { force: true })
      return
    } catch (error) {
      if (
        process.platform !== "win32" ||
        attempt >= WINDOWS_CLEANUP_RETRIES ||
        (!hasCode(error, "EPERM") && !hasCode(error, "EBUSY"))
      )
        throw error
      Atomics.wait(sleeper, 0, 0, WINDOWS_CLEANUP_RETRY_MS)
    }
  }
}

function restoreQuarantinedLock(path: string, quarantinePath: string): void {
  try {
    fs.linkSync(quarantinePath, path)
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error
  }
  fs.rmSync(quarantinePath, { force: true })
}

// Windows can briefly refuse the quarantining rename of a stale lock with a sharing violation
// (EPERM/EBUSY) while antivirus or the indexer still holds the file open - the same class
// removeWindowsContendedFile below tolerates for the final unlink, which POSIX rename does not
// have. Retry the rename so a stale sentinel clears on a loaded runner instead of crashing the
// reclaim, then surface a persistent refusal instead of hiding it.
function quarantineStaleLock(path: string, quarantinePath: string): boolean {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(path, quarantinePath)
      return true
    } catch (error) {
      if (hasCode(error, "ENOENT")) return false
      if (attempt >= WINDOWS_CLEANUP_RETRIES || (!hasCode(error, "EPERM") && !hasCode(error, "EBUSY"))) throw error
      Atomics.wait(sleeper, 0, 0, WINDOWS_CLEANUP_RETRY_MS)
    }
  }
}

type RunArtifactIndex = {
  readonly keyFilesByRun: ReadonlyMap<string, readonly string[]>
  readonly lockFilesByRun: ReadonlyMap<string, readonly string[]>
}

function appendTo(index: Map<string, string[]>, runId: unknown, name: string): void {
  if (typeof runId !== "string") return
  const existing = index.get(runId)
  if (existing === undefined) index.set(runId, [name])
  else existing.push(name)
}

function indexRunArtifacts(paths: DagStorePaths): RunArtifactIndex {
  const keyFilesByRun = new Map<string, string[]>()
  for (const entry of readDagDirectory(paths.keys)) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue
    const value = readJsonFile(join(paths.keys, entry.name))
    if (isRecord(value)) appendTo(keyFilesByRun, value.runId, entry.name)
  }
  const lockFilesByRun = new Map<string, string[]>()
  for (const entry of readDagDirectory(paths.locks)) {
    if (!entry.isFile() || !entry.name.startsWith("task-owner-") || !entry.name.endsWith(".lock")) continue
    try {
      const value = JSON.parse(fs.readFileSync(join(paths.locks, entry.name), "utf8")) as unknown
      if (isRecord(value)) appendTo(lockFilesByRun, value.runId, entry.name)
    } catch (error) {
      if (!hasCode(error, "ENOENT") && !(error instanceof SyntaxError)) throw error
    }
  }
  return { keyFilesByRun, lockFilesByRun }
}

function pruneRunArtifacts(
  paths: DagStorePaths,
  runId: DagRunId,
  artifacts: RunArtifactIndex,
  tryLocked: (path: string, operation: () => boolean) => boolean,
): boolean {
  const keys = artifacts.keyFilesByRun.get(runId) ?? []
  const locks = [...keys.map((name) => `key-${name.slice(0, -5)}.lock`), ...(artifacts.lockFilesByRun.get(runId) ?? [])]
  // A key can be rebound after the directory scan. Fence its current binding and never unlink
  // another writer's lock. All acquisitions here are nonblocking, including the reverse key/run order.
  function remove(index: number): boolean {
    const lock = locks[index]
    if (lock !== undefined) return tryLocked(join(paths.locks, lock), () => remove(index + 1))
    fs.rmSync(paths.event(runId), { force: true })
    fs.rmSync(join(paths.results, runId), { recursive: true, force: true })
    fs.rmSync(join(paths.root, "skills", `${runId}.json`), { force: true })
    for (const name of keys) {
      const path = join(paths.keys, name)
      if (readOptionalString(readJsonFile(path), "runId") === runId) fs.rmSync(path, { force: true })
    }
    fs.rmSync(paths.run(runId), { force: true })
    return true
  }
  return remove(0)
}

// Exported with assertSupportedSchema above, for the same reason.
export function assertSafeSegment(value: string, label: string): void {
  if (!isSafeDagPathSegment(value)) {
    throw new Error(`Invalid ${label}`)
  }
}

function readOptionalString(value: unknown, key: string): string | undefined {
  return isRecord(value) && typeof value[key] === "string" ? value[key] : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function hasCode(error: unknown, expected: string): boolean {
  return error instanceof Error && "code" in error && error.code === expected
}
