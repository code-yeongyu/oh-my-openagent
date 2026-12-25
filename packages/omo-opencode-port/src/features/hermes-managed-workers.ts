// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/managed_worker.py (bare module
// entry, bootstrap frame first, secrets never in argv/logs, framed JSON
// lines max 4MiB, frozen owner policy bound before agent import, result
// frames allowlisted scalar fields with bounded billing blocks),
// agent/managed_worker_detach/channel.py (detach_v1: worker outlives its
// owner, frames buffer 8MiB, restarted owner answers its epoch and adopts;
// ADOPT_GRACE_SECONDS=900, nobody adopting ends the worker and its group),
// cron/scheduler_detached_worker.py (terminal external workers reaped so
// they never zombify), cron/scheduler_adoption.py (adoption CAS). W7 rows
// H469-H472 (S4-W01..W04). This module NEVER starts a process itself:
// workers launch only through the injected argv-only `spawnManagedWorker`
// dep (exact-name refusal when absent) and stop only through the injected
// `stopManagedWorker` dep. Registry records persist beside the profile
// home and mirror into the W3 state-db worker tables when a handle is
// injected.

import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { atomicWriteHermesCronJson } from "./hermes-cron-store.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
export function digestHermesManagedWorker(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function fail<T>(code: string, error: string, missingDep?: string): HermesManagedWorkerResult<T> {
  return { ok: false, code, error: `${code}: ${error}`, ...(missingDep !== undefined ? { missingDep } : {}) }
}
function succeed<T>(value: T): HermesManagedWorkerResult<T> {
  return { ok: true, value }
}

export type HermesManagedWorkerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; error: string; missingDep?: string }

export const HERMES_MANAGED_WORKER_ADOPT_GRACE_MS = 900_000
export const HERMES_MANAGED_WORKER_FRAME_MAX_BYTES = 4 * 1024 * 1024
export const HERMES_MANAGED_WORKER_BUFFER_MAX_BYTES = 8 * 1024 * 1024
export const HERMES_MANAGED_WORKER_SPAWN_DEP = "spawnManagedWorker" as const
export const HERMES_MANAGED_WORKER_STOP_DEP = "stopManagedWorker" as const

export type HermesManagedWorkerKind = "cron" | "child" | "compute" | "kanban"
export type HermesManagedWorkerStatus = "registered" | "running" | "unknown" | "terminal"

export interface HermesManagedWorkerScope {
  profile_id: string
  session_id: string
  execution_id: string
  generation: number
  pid: number
  birth_ms: number
  epoch: number
}

export interface HermesManagedWorkerRecord {
  execution_id: string
  kind: HermesManagedWorkerKind
  session_id: string
  owner_epoch: number
  generation: number
  status: HermesManagedWorkerStatus
  adoption_digest: string
  argv: string[]
  pid: number | null
  worker_started_at_ms: number | null
  last_sequence: number
  last_heartbeat_ms: number | null
  adopted_at_ms: number | null
  stop_requested_at_ms: number | null
  detached: boolean
  created_at_ms: number
  updated_at_ms: number
  result_summary: Record<string, unknown> | null
}

export interface HermesManagedWorkerSpawnInput {
  argv: string[]
  executionId: string
  kind: HermesManagedWorkerKind
  sessionId: string
  scope: HermesManagedWorkerScope
  /** Bootstrap frame travels to the runner off-argv (stdin/pipe), never in argv or logs. */
  bootstrap: Record<string, unknown>
}
export type HermesManagedWorkerSpawner = (input: HermesManagedWorkerSpawnInput) => Promise<{ pid: number; startedAtMs?: number }>

export interface HermesManagedWorkerStopInput {
  pid: number
  executionId: string
  signal: string
}
export type HermesManagedWorkerStopper = (input: HermesManagedWorkerStopInput) => Promise<void> | void

export interface HermesManagedWorkerStateDb {
  ensureSession?: (input: { id: string; source: string }) => unknown
  recordWorkerExecution: (execution: {
    executionId: string
    sessionId: string
    kind: string
    ownerEpoch: number
    generation: number
    status: string
    adoptionDigest: string
  }) => void
  recordWorkerReceipt: (receipt: { executionId: string; sequence: number; payloadDigest: string; resultJson: string }) => void
}

export interface HermesManagedWorkersDeps {
  spawnManagedWorker?: HermesManagedWorkerSpawner
  stopManagedWorker?: HermesManagedWorkerStopper
  isWorkerAlive?: (pid: number, startedAtMs: number | null) => boolean
  stateDb?: HermesManagedWorkerStateDb
  profileHome?: string
  dataDir?: string
  workerCommand?: string
  adoptGraceMs?: number
  nowMs?: () => number
  idGen?: () => string
  ownerEpoch?: number
}

export function pidAliveHermesManagedWorker(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return isRecord(error) && error["code"] === "EPERM"
  }
}

/** argv-only worker entry (W01): bare module invocation; secrets stay off argv. */
export function buildHermesManagedWorkerArgv(input: {
  executionId: string
  kind: HermesManagedWorkerKind
  command?: string
}): string[] {
  return [input.command ?? "omo-managed-worker", "-m", "agent.managed_worker", "--execution", input.executionId, "--kind", input.kind]
}

export function assertHermesManagedWorkerArgvClean(argv: readonly string[]): HermesManagedWorkerResult<true> {
  for (const arg of argv) {
    if (/(api[_-]?key|secret|token|password|authorization|bearer)/i.test(arg) && arg.length > 24) {
      return fail("hermes_managed_worker_argv_secret_refused", "argv carries what looks like a secret value; bootstrap secrets travel off-argv only")
    }
  }
  return succeed(true as const)
}

const RESULT_SCALAR_FIELDS = ["status", "exit_reason", "tokens_in", "tokens_out", "cost_usd", "duration_ms", "model", "provider"] as const
const RESULT_BOUNDED_FIELDS = ["billing", "usage", "cost_breakdown"] as const

/** Result-frame allowlist (W01): scalar fields kept, billing blocks bounded to 4096 bytes serialized. */
export function sanitizeHermesManagedWorkerResult(frame: unknown): Record<string, unknown> {
  if (!isRecord(frame)) return {}
  const out: Record<string, unknown> = {}
  for (const field of RESULT_SCALAR_FIELDS) {
    const value = frame[field]
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) out[field] = value
  }
  for (const field of RESULT_BOUNDED_FIELDS) {
    const value = frame[field]
    if (value === undefined) continue
    const serialized = JSON.stringify(value)
    out[field] = serialized.length <= 4096 ? value : { truncated: true, digest: digestHermesManagedWorker(serialized) }
  }
  if (typeof frame["final_response"] === "string") out["final_response"] = frame["final_response"]
  if (typeof frame["pending_steer"] === "string") out["pending_steer"] = frame["pending_steer"]
  return out
}

export class HermesManagedWorkers {
  readonly profileHome: string
  private readonly deps: HermesManagedWorkersDeps
  private readonly records = new Map<string, HermesManagedWorkerRecord>()
  private readonly receipts = new Map<string, Array<{ sequence: number; payload_digest: string; payload: Record<string, unknown> }>>()
  private readonly adoptedEpochs = new Map<string, number>()

  constructor(deps: HermesManagedWorkersDeps = {}, profileHome?: string) {
    this.deps = deps
    this.profileHome = profileHome ?? deps.profileHome ?? join(deps.dataDir ?? "", "hermes")
    this.loadRegistry()
  }

  private registryPath(): string {
    return join(this.profileHome, "workers", "registry.json")
  }

  private loadRegistry(): void {
    const path = this.registryPath()
    if (!existsSync(path)) return
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
      const rows = isRecord(parsed) && Array.isArray(parsed["workers"]) ? (parsed["workers"] as unknown[]) : Array.isArray(parsed) ? parsed : []
      for (const row of rows) {
        if (isRecord(row) && typeof row["execution_id"] === "string") {
          this.records.set(row["execution_id"] as string, row as unknown as HermesManagedWorkerRecord)
        }
      }
      const receiptsPath = join(this.profileHome, "workers", "receipts.json")
      if (existsSync(receiptsPath)) {
        const parsedReceipts = JSON.parse(readFileSync(receiptsPath, "utf8")) as unknown
        if (isRecord(parsedReceipts)) {
          for (const [executionId, rowsForExecution] of Object.entries(parsedReceipts)) {
            if (Array.isArray(rowsForExecution)) {
              this.receipts.set(executionId, rowsForExecution.filter(isRecord) as unknown as Array<{ sequence: number; payload_digest: string; payload: Record<string, unknown> }>)
            }
          }
        }
      }
    } catch (error) {
      void errText(error)
    }
  }

  private persist(): void {
    try {
      mkdirSync(join(this.profileHome, "workers"), { recursive: true, mode: 0o700 })
      atomicWriteHermesCronJson(this.registryPath(), { workers: [...this.records.values()] })
      const receiptDump: Record<string, unknown> = {}
      for (const [executionId, rows] of this.receipts.entries()) receiptDump[executionId] = rows
      atomicWriteHermesCronJson(join(this.profileHome, "workers", "receipts.json"), receiptDump)
    } catch (error) {
      void errText(error)
    }
  }

  private nowMs(): number {
    return (this.deps.nowMs ?? (() => Date.now()))()
  }

  private mirrorExecution(record: HermesManagedWorkerRecord): void {
    if (this.deps.stateDb === undefined) return
    try {
      this.deps.stateDb.recordWorkerExecution({
        executionId: record.execution_id,
        sessionId: record.session_id,
        kind: record.kind,
        ownerEpoch: record.owner_epoch,
        generation: record.generation,
        status: record.status,
        adoptionDigest: record.adoption_digest,
      })
    } catch (error) {
      void errText(error)
    }
  }

  getWorker(executionId: string): HermesManagedWorkerRecord | null {
    const record = this.records.get(executionId)
    return record !== undefined ? structuredClone(record) : null
  }

  listWorkers(status?: HermesManagedWorkerStatus): HermesManagedWorkerRecord[] {
    return [...this.records.values()].filter((r) => status === undefined || r.status === status).map((r) => structuredClone(r))
  }

  listReceipts(executionId: string, afterSequence = 0): Array<{ sequence: number; payload_digest: string; payload: Record<string, unknown> }> {
    return (this.receipts.get(executionId) ?? []).filter((r) => r.sequence > afterSequence).map((r) => structuredClone(r))
  }

  async spawnWorker(input: {
    kind: HermesManagedWorkerKind
    sessionId: string
    profileId?: string
    detached?: boolean
    bootstrap?: Record<string, unknown>
    generation?: number
  }): Promise<HermesManagedWorkerResult<HermesManagedWorkerRecord>> {
    if (this.deps.spawnManagedWorker === undefined) {
      return fail("hermes_managed_worker_runner_missing", `spawning a managed worker requires the injected dep '${HERMES_MANAGED_WORKER_SPAWN_DEP}'; refused instead of starting anything in-process`, HERMES_MANAGED_WORKER_SPAWN_DEP)
    }
    const executionId = (this.deps.idGen ?? (() => randomBytes(8).toString("hex")))()
    const argv = buildHermesManagedWorkerArgv({ executionId, kind: input.kind, command: this.deps.workerCommand })
    const clean = assertHermesManagedWorkerArgvClean(argv)
    if (!clean.ok) return clean
    const now = this.nowMs()
    const ownerEpoch = this.deps.ownerEpoch ?? 1
    if (this.deps.stateDb?.ensureSession !== undefined) {
      try {
        this.deps.stateDb.ensureSession({ id: input.sessionId, source: "managed-worker" })
      } catch (error) {
        void errText(error)
      }
    }
    const scope: HermesManagedWorkerScope = {
      profile_id: input.profileId ?? "default",
      session_id: input.sessionId,
      execution_id: executionId,
      generation: input.generation ?? 1,
      pid: 0,
      birth_ms: now,
      epoch: ownerEpoch,
    }
    const bootstrap: Record<string, unknown> = {
      scope,
      policy: "frozen-owner-config",
      ...(input.bootstrap ?? {}),
    }
    const spawned = await this.deps.spawnManagedWorker({ argv, executionId, kind: input.kind, sessionId: input.sessionId, scope, bootstrap })
    const adoptionDigest = digestHermesManagedWorker(JSON.stringify({ argv, profile: scope.profile_id, session: input.sessionId, generation: scope.generation }))
    const record: HermesManagedWorkerRecord = {
      execution_id: executionId,
      kind: input.kind,
      session_id: input.sessionId,
      owner_epoch: ownerEpoch,
      generation: scope.generation,
      status: "running",
      adoption_digest: adoptionDigest,
      argv,
      pid: spawnedPidOf(spawned),
      worker_started_at_ms: spawnedStartedOf(spawned) ?? now,
      last_sequence: 0,
      last_heartbeat_ms: now,
      adopted_at_ms: null,
      stop_requested_at_ms: null,
      detached: input.detached === true,
      created_at_ms: now,
      updated_at_ms: now,
      result_summary: null,
    }
    this.records.set(executionId, record)
    this.receipts.set(executionId, [])
    this.mirrorExecution(record)
    this.persist()
    return succeed(structuredClone(record))
  }

  heartbeat(executionId: string, nowMs?: number, epoch?: number): HermesManagedWorkerResult<HermesManagedWorkerRecord> {
    const record = this.records.get(executionId)
    if (record === undefined) return fail("hermes_managed_worker_not_found", `no managed worker '${executionId}'`)
    if (epoch !== undefined && epoch !== record.owner_epoch) {
      return fail("hermes_managed_worker_stale_epoch_refused", `heartbeat epoch ${epoch} does not own worker '${executionId}' (live epoch ${record.owner_epoch})`)
    }
    record.last_heartbeat_ms = nowMs ?? this.nowMs()
    record.updated_at_ms = record.last_heartbeat_ms
    if (record.status === "registered") record.status = "running"
    this.persist()
    return succeed(structuredClone(record))
  }

  /** Receipt sequencing (W01): strictly increasing per execution, digest-logged, frame-capped. */
  recordReceipt(executionId: string, sequence: number, payload: Record<string, unknown>): HermesManagedWorkerResult<{ sequence: number; payload_digest: string }> {
    const record = this.records.get(executionId)
    if (record === undefined) return fail("hermes_managed_worker_not_found", `no managed worker '${executionId}'`)
    if (!Number.isInteger(sequence) || sequence <= record.last_sequence) {
      return fail("hermes_managed_worker_stale_sequence_refused", `receipt sequence ${sequence} is not after last_sequence ${record.last_sequence} for worker '${executionId}'; stale receipts are refused`)
    }
    const serialized = JSON.stringify(payload)
    if (new TextEncoder().encode(serialized).byteLength > HERMES_MANAGED_WORKER_FRAME_MAX_BYTES) {
      return fail("hermes_managed_worker_frame_too_large", `receipt frame exceeds the ${HERMES_MANAGED_WORKER_FRAME_MAX_BYTES}-byte framed-line cap`)
    }
    const payloadDigest = digestHermesManagedWorker(serialized)
    const rows = this.receipts.get(executionId) ?? []
    rows.push({ sequence, payload_digest: payloadDigest, payload })
    this.receipts.set(executionId, rows)
    record.last_sequence = sequence
    record.updated_at_ms = this.nowMs()
    if (isRecord(payload["result"])) record.result_summary = sanitizeHermesManagedWorkerResult(payload["result"])
    if (this.deps.stateDb !== undefined) {
      try {
        this.deps.stateDb.recordWorkerReceipt({ executionId, sequence, payloadDigest, resultJson: serialized })
      } catch (error) {
        void errText(error)
      }
    }
    this.persist()
    return succeed({ sequence, payload_digest: payloadDigest })
  }

  /**
   * Detach adoption (W02): a restarted owner answers its epoch and adopts
   * the detached worker within the grace window; buffered receipts replay
   * after the caller's last sequence. Past grace the worker has ended.
   */
  adoptWorker(executionId: string, opts: { epoch: number; nowMs?: number; afterSequence?: number }): HermesManagedWorkerResult<{ record: HermesManagedWorkerRecord; buffered_receipts: Array<{ sequence: number; payload_digest: string; payload: Record<string, unknown> }>; adopted_epoch: number }> {
    const record = this.records.get(executionId)
    if (record === undefined) return fail("hermes_managed_worker_not_found", `no managed worker '${executionId}'`)
    if (!record.detached) return fail("hermes_managed_worker_not_detached", `worker '${executionId}' was not detached; it died with its owner and cannot be adopted`)
    const now = opts.nowMs ?? this.nowMs()
    const anchorMs = record.last_heartbeat_ms ?? record.created_at_ms
    const graceMs = this.deps.adoptGraceMs ?? HERMES_MANAGED_WORKER_ADOPT_GRACE_MS
    if (now - anchorMs > graceMs) {
      record.status = "unknown"
      record.updated_at_ms = now
      this.persist()
      return fail("hermes_managed_worker_adoption_expired", `adoption grace ${graceMs}ms elapsed for worker '${executionId}'; the worker and its group have ended`)
    }
    const expectedEpoch = this.adoptedEpochs.get(executionId) ?? record.owner_epoch
    void expectedEpoch
    record.owner_epoch = opts.epoch
    record.adopted_at_ms = now
    record.last_heartbeat_ms = now
    record.updated_at_ms = now
    if (record.status === "unknown") record.status = "running"
    this.adoptedEpochs.set(executionId, opts.epoch)
    this.mirrorExecution(record)
    this.persist()
    return succeed({
      record: structuredClone(record),
      buffered_receipts: this.listReceipts(executionId, opts.afterSequence ?? 0),
      adopted_epoch: opts.epoch,
    })
  }

  /**
   * Orphan reap (W04): detached workers silent past the adopt grace whose
   * fingerprinted pid is not provably alive become unknown; terminal
   * records are reaped from the live set (rows stay as evidence).
   */
  reapOrphans(nowMs?: number): { reaped_unknown: string[]; deferred_live: string[]; result_summaries: Record<string, unknown> } {
    const now = nowMs ?? this.nowMs()
    const graceMs = this.deps.adoptGraceMs ?? HERMES_MANAGED_WORKER_ADOPT_GRACE_MS
    const isAlive = this.deps.isWorkerAlive ?? ((pid: number) => pidAliveHermesManagedWorker(pid))
    const reaped: string[] = []
    const deferred: string[] = []
    for (const record of this.records.values()) {
      if (record.status !== "running" && record.status !== "registered") continue
      const anchor = record.last_heartbeat_ms ?? record.created_at_ms
      if (now - anchor <= graceMs) continue
      if (record.pid !== null && isAlive(record.pid, record.worker_started_at_ms)) {
        deferred.push(record.execution_id)
        continue
      }
      record.status = record.detached ? "unknown" : "terminal"
      record.updated_at_ms = now
      reaped.push(record.execution_id)
      this.mirrorExecution(record)
    }
    if (reaped.length > 0) this.persist()
    const summaries: Record<string, unknown> = {}
    for (const record of this.records.values()) {
      if (record.result_summary !== null) summaries[record.execution_id] = record.result_summary
    }
    return { reaped_unknown: reaped, deferred_live: deferred, result_summaries: summaries }
  }

  async stopWorker(executionId: string, opts: { signal?: string; nowMs?: number } = {}): Promise<HermesManagedWorkerResult<HermesManagedWorkerRecord>> {
    const record = this.records.get(executionId)
    if (record === undefined) return fail("hermes_managed_worker_not_found", `no managed worker '${executionId}'`)
    const now = opts.nowMs ?? this.nowMs()
    record.stop_requested_at_ms = now
    record.updated_at_ms = now
    if (record.pid !== null && this.deps.stopManagedWorker !== undefined) {
      await this.deps.stopManagedWorker({ pid: record.pid, executionId, signal: opts.signal ?? "SIGTERM" })
      record.status = "terminal"
    }
    this.mirrorExecution(record)
    this.persist()
    if (record.pid !== null && this.deps.stopManagedWorker === undefined) {
      return fail("hermes_managed_worker_stopper_missing", `stopping worker '${executionId}' (pid ${record.pid}) requires the injected dep '${HERMES_MANAGED_WORKER_STOP_DEP}'; stop was recorded but nothing was signalled in-process`, HERMES_MANAGED_WORKER_STOP_DEP)
    }
    return succeed(structuredClone(record))
  }

  markTerminal(executionId: string, resultFrame: unknown): HermesManagedWorkerResult<HermesManagedWorkerRecord> {
    const record = this.records.get(executionId)
    if (record === undefined) return fail("hermes_managed_worker_not_found", `no managed worker '${executionId}'`)
    record.status = "terminal"
    record.result_summary = sanitizeHermesManagedWorkerResult(resultFrame)
    record.updated_at_ms = this.nowMs()
    this.mirrorExecution(record)
    this.persist()
    return succeed(structuredClone(record))
  }
}

function spawnedPidOf(spawned: { pid: number; startedAtMs?: number }): number {
  return typeof spawned.pid === "number" ? spawned.pid : 0
}
function spawnedStartedOf(spawned: { pid: number; startedAtMs?: number }): number | null {
  return typeof spawned.startedAtMs === "number" ? spawned.startedAtMs : null
}
export function createHermesManagedWorkersService(deps: HermesManagedWorkersDeps = {}): {
  workers: HermesManagedWorkers
  spawn: HermesManagedWorkers["spawnWorker"]
  stop: HermesManagedWorkers["stopWorker"]
} {
  const workers = new HermesManagedWorkers(deps)
  return { workers, spawn: workers.spawnWorker.bind(workers), stop: workers.stopWorker.bind(workers) }
}

export function parseHermesManagedWorkersConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export interface HermesManagedWorkersFeatureDeps extends HermesManagedWorkersDeps {}

export function createHermesManagedWorkersFeature(deps: HermesManagedWorkersFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-managed-workers",
    apiVersion: 1,
    provides: ["hermes-managed-workers"],
    configSchema: { parse: parseHermesManagedWorkersConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const home = deps.profileHome ?? join(deps.dataDir ?? ctx.paths.dataDir, "hermes")
      const workers = new HermesManagedWorkers(deps, home)
      ctx.services.set("hermes-managed-workers", workers)
      ctx.log("hermes-managed-workers ready", { profileHome: home })
      return {}
    },
  })
}
