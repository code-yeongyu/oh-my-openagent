// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` trajectory_compressor.py (protect head
// system/human/first-gpt/first-tool + last 4 turns, target_max_tokens 15250,
// never split tool_call/tool_response pairs), agent/memory_manager.py
// on_pre_compress checkpoint (v1 best-effort, v2 fail-closed), DDL
// compression_locks/session_turn_leases plus sessions compression
// cooldown/streak columns, session_retention.py (auto-archive idle >=3d
// throttle 24h lineage-tip pinned excluded; auto-prune retention_days 90
// throttle 24h; reap stale open-empty fire-driven rows; close orphaned open
// cron/kanban/subagent/CLI rows; messaging/UI never touched; VACUUM only
// when rows freed AND >=30d AND freelist ratio >25% AND no blocking holder;
// after_sessions_removed order hook -> spillover/media -> transcript files),
// persistence/sqlite/conversation/_store/prune_rewrite.py + search.py
// SUPERSEDED_ORIGINAL_SQL (compacted visibility).
// W3 rows H299-H305 (R01-R07). No timers: the daemon drives sweeps through
// the exported drive functions with an injected clock.

import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  CompressionBusy,
  CompressionInProgress,
  CompressionPublishRefused,
  TurnLeaseLost,
  SUPERSEDED_ORIGINAL_SQL,
  type HermesStateHandle,
} from "./hermes-state-db.ts"
import { redactTextForEgress, type MemoryManager } from "./hermes-memory-providers.ts"

export { SUPERSEDED_ORIGINAL_SQL }

export const DEFAULT_TARGET_MAX_TOKENS = 15250
export const DEFAULT_SUMMARY_TARGET_TOKENS = 600
export const PROTECT_LAST_N_TURNS = 4
export const AUTO_ARCHIVE_IDLE_DAYS = 3
export const DEFAULT_RETENTION_DAYS = 90
export const SWEEP_THROTTLE_HOURS = 24
export const STALE_OPEN_EMPTY_MIN_AGE_S = 24 * 3600
export const AUTO_VACUUM_MIN_FREELIST_RATIO = 0.25
export const MIN_VACUUM_INTERVAL_DAYS = 30
export const ORPHAN_REAP_END_REASON = "startup_orphan_reap"

export const STALE_OPEN_EMPTY_SOURCES = ["cron", "kanban", "subagent", "tool", "recovered"] as const
export const AUTO_PRUNE_STALE_OPEN_SOURCES = ["cli", "cron", "kanban", "acp", "api_server", "subagent", "tool", "recovered"] as const
export const NEVER_TOUCHED_SOURCES = [
  "telegram",
  "discord",
  "slack",
  "whatsapp",
  "signal",
  "matrix",
  "mattermost",
  "email",
  "desktop",
  "tui",
] as const

// ---------------------------------------------------------------------------
// R01: offline trajectory compressor
// ---------------------------------------------------------------------------

export class TrajectorySummarizerMissing extends Error {
  readonly dependency = "summarize"
  constructor() {
    super("Trajectory compression requires an injected summarizer dependency named `summarize`; none was provided, so no compression was attempted.")
    this.name = "TrajectorySummarizerMissing"
  }
}

export type TrajectoryRole = "system" | "human" | "gpt" | "tool"

export interface TrajectoryMessage {
  from?: string
  role?: string
  value?: string
  content?: string
  [key: string]: unknown
}

export type TrajectorySummarizer = (content: string) => string | Promise<string>

export interface CompressTrajectoryOptions {
  targetMaxTokens?: number
  summaryTargetTokens?: number
  protectLastTurns?: number
  summarize?: TrajectorySummarizer
  tokenCounter?: (text: string) => number
}

export interface CompressTrajectoryResult {
  messages: TrajectoryMessage[]
  compressed: boolean
  stillOverLimit: boolean
  originalTokens: number
  compressedTokens: number
  turnsRemoved: number
  region: { start: number; until: number } | null
}

function roleOf(message: TrajectoryMessage): TrajectoryRole {
  const raw = String(message.from ?? message.role ?? "").toLowerCase()
  if (raw === "system") return "system"
  if (raw === "tool") return "tool"
  if (raw === "assistant" || raw === "gpt") return "gpt"
  return "human"
}

function valueOf(message: TrajectoryMessage): string {
  if (typeof message.value === "string") return message.value
  if (typeof message.content === "string") return message.content
  return ""
}

function withValue(message: TrajectoryMessage, value: string): TrajectoryMessage {
  if ("value" in message) return { ...message, value }
  if ("content" in message) return { ...message, content: value }
  return { ...message, value }
}

function summaryMessageLike(sample: TrajectoryMessage, summary: string): TrajectoryMessage {
  if ("role" in sample && sample.role !== undefined) return { role: "user", content: summary }
  return { from: "human", value: summary }
}

function snapBoundary(roles: readonly TrajectoryRole[], idx: number, minIdx: number, maxIdx: number): number {
  const clean = (i: number): boolean => i >= roles.length || roles[i] !== "tool"
  let forward = idx
  while (forward < maxIdx && !clean(forward)) forward += 1
  if (clean(forward)) return forward
  let backward = idx
  while (backward > minIdx && !clean(backward)) backward -= 1
  return backward
}

export async function compressTrajectory(
  messages: readonly TrajectoryMessage[],
  opts: CompressTrajectoryOptions = {},
): Promise<CompressTrajectoryResult> {
  const targetMaxTokens = opts.targetMaxTokens ?? DEFAULT_TARGET_MAX_TOKENS
  const summaryTargetTokens = opts.summaryTargetTokens ?? DEFAULT_SUMMARY_TARGET_TOKENS
  const protectLast = opts.protectLastTurns ?? PROTECT_LAST_N_TURNS
  const counter = opts.tokenCounter ?? ((text: string) => Math.ceil(text.length / 4))
  const roles = messages.map(roleOf)
  const values = messages.map(valueOf)
  const turnTokens = values.map((v) => counter(v))
  const total = turnTokens.reduce((a, b) => a + b, 0)
  const unchanged: CompressTrajectoryResult = {
    messages: [...messages],
    compressed: false,
    stillOverLimit: total > targetMaxTokens,
    originalTokens: total,
    compressedTokens: total,
    turnsRemoved: 0,
    region: null,
  }
  if (total <= targetMaxTokens) return unchanged

  const n = messages.length
  const firstSeen = new Map<TrajectoryRole, number>()
  roles.forEach((role, i) => {
    if (!firstSeen.has(role)) firstSeen.set(role, i)
  })
  const protectedSet = new Set<number>()
  for (const role of ["system", "human", "gpt", "tool"] as const) {
    const idx = firstSeen.get(role)
    if (idx !== undefined) protectedSet.add(idx)
  }
  for (let i = Math.max(0, n - protectLast); i < n; i += 1) protectedSet.add(i)
  const head = [...protectedSet].filter((i) => i < Math.floor(n / 2))
  const tail = [...protectedSet].filter((i) => i >= Math.floor(n / 2))
  let start = head.length > 0 ? Math.max(...head) + 1 : 0
  const end = tail.length > 0 ? Math.min(...tail) : n
  start = snapBoundary(roles, start, start, end)
  if (start >= end) return unchanged

  const targetToCompress = total - targetMaxTokens + summaryTargetTokens
  let accumulated = 0
  let until = start
  for (let i = start; i < end; i += 1) {
    accumulated += turnTokens[i]!
    until = i + 1
    if (accumulated >= targetToCompress) break
  }
  if (accumulated < targetToCompress && until < end) until = end
  until = snapBoundary(roles, until, start, end)
  const regionTokens = turnTokens.slice(start, until).reduce((a, b) => a + b, 0)
  if (until <= start || regionTokens <= summaryTargetTokens) return unchanged

  if (opts.summarize === undefined) throw new TrajectorySummarizerMissing()
  const regionContent = messages
    .slice(start, until)
    .map((message, offset) => `[Turn ${start + offset} - ${roleOf(message).toUpperCase()}]:\n${valueOf(message)}`)
    .join("\n\n")
  const summary = await opts.summarize(regionContent)
  if (typeof summary !== "string" || summary.trim() === "") {
    throw new Error("Trajectory summarizer returned no summary text")
  }
  const compressed: TrajectoryMessage[] = []
  for (let i = 0; i < start; i += 1) {
    const message = messages[i]!
    if (roleOf(message) === "system") {
      compressed.push(withValue(message, `${valueOf(message)}\n[Trajectory compressed: middle turns summarized.]`))
    } else {
      compressed.push({ ...message })
    }
  }
  compressed.push(summaryMessageLike(messages[start] ?? samplesTurn(messages), summary))
  for (let i = until; i < n; i += 1) compressed.push({ ...messages[i]! })
  const compressedTokens = compressed.reduce((acc, m) => acc + counter(valueOf(m)), 0)
  return {
    messages: compressed,
    compressed: true,
    stillOverLimit: compressedTokens > targetMaxTokens,
    originalTokens: total,
    compressedTokens,
    turnsRemoved: messages.length - compressed.length,
    region: { start, until },
  }
}

function samplesTurn(messages: readonly TrajectoryMessage[]): TrajectoryMessage {
  return messages[0] ?? { from: "human", value: "" }
}

// ---------------------------------------------------------------------------
// R02: pre-compress checkpoint
// ---------------------------------------------------------------------------

export class CompressionCheckpointRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CompressionCheckpointRefused"
  }
}

export interface CheckpointBeforeCompressOptions {
  requireCheckpoint?: boolean
  evidenceMessages?: readonly Record<string, unknown>[]
}

export async function checkpointBeforeCompress(
  manager: MemoryManager,
  messages: readonly Record<string, unknown>[],
  opts: CheckpointBeforeCompressOptions = {},
): Promise<string> {
  const requireCheckpoint = opts.requireCheckpoint ?? false
  try {
    const text = await manager.onPreCompress(messages, {
      evidenceMessages: opts.evidenceMessages,
      requireCheckpoint,
    })
    const clean = redactTextForEgress(typeof text === "string" ? text : "")
    if (requireCheckpoint && clean.trim() === "") {
      throw new CompressionCheckpointRefused(
        "Pre-compress checkpoint produced no durable evidence; keeping the uncompressed transcript (compression refused).",
      )
    }
    return clean
  } catch (error) {
    if (requireCheckpoint) {
      if (error instanceof CompressionCheckpointRefused) throw error
      throw new CompressionCheckpointRefused(error instanceof Error ? error.message : String(error))
    }
    return ""
  }
}

// ---------------------------------------------------------------------------
// R03: compression and turn leases
// ---------------------------------------------------------------------------

export interface LeaseHandle {
  holder: string
  expiresAt: number
}

export function acquireCompressionLock(
  handle: HermesStateHandle,
  sessionId: string,
  holder: string,
  ttlSeconds: number,
  nowSec?: number,
): LeaseHandle {
  handle.requireWritable()
  const now = nowSec ?? handle.now()
  const cooldownUntil = handle.sessionCooldownUntil(sessionId)
  if (cooldownUntil !== null && cooldownUntil > now) {
    throw new CompressionBusy(sessionId, `Compression for session '${sessionId}' is in failure cooldown until ${cooldownUntil}`)
  }
  const existing = handle.getCompressionLock(sessionId)
  if (existing !== null && existing.expiresAt > now && existing.holder !== holder) {
    throw new CompressionInProgress(sessionId)
  }
  const expiresAt = now + ttlSeconds
  handle.putCompressionLock(sessionId, holder, now, expiresAt)
  return { holder, expiresAt }
}

export function releaseCompressionLock(handle: HermesStateHandle, sessionId: string, holder: string): boolean {
  handle.requireWritable()
  const existing = handle.getCompressionLock(sessionId)
  if (existing === null) return false
  if (existing.holder !== holder) throw new CompressionBusy(sessionId)
  return handle.deleteCompressionLock(sessionId, holder)
}

export function validateCompressionPublish(handle: HermesStateHandle, sessionId: string, holder: string, nowSec?: number): void {
  const now = nowSec ?? handle.now()
  const existing = handle.getCompressionLock(sessionId)
  if (existing === null || existing.holder !== holder || existing.expiresAt <= now) {
    throw new CompressionPublishRefused(sessionId, `Compression publish refused for session '${sessionId}': the caller does not hold a live compression lock`)
  }
}

export function acquireTurnLease(
  handle: HermesStateHandle,
  conversationId: string,
  holder: string,
  ttlSeconds: number,
  nowSec?: number,
): LeaseHandle {
  handle.requireWritable()
  const now = nowSec ?? handle.now()
  const existing = handle.getTurnLease(conversationId)
  if (existing !== null && existing.expiresAt > now && existing.holder !== holder) {
    throw new TurnLeaseLost(conversationId, `Turn lease for '${conversationId}' is held by another writer`)
  }
  const expiresAt = now + ttlSeconds
  handle.putTurnLease(conversationId, holder, now, expiresAt)
  return { holder, expiresAt }
}

export function releaseTurnLease(handle: HermesStateHandle, conversationId: string, holder: string): boolean {
  handle.requireWritable()
  const existing = handle.getTurnLease(conversationId)
  if (existing === null) return false
  if (existing.holder !== holder) throw new TurnLeaseLost(conversationId)
  return handle.deleteTurnLease(conversationId, holder)
}

export function assertTurnLeaseHeld(handle: HermesStateHandle, conversationId: string, holder: string, nowSec?: number): void {
  const now = nowSec ?? handle.now()
  const existing = handle.getTurnLease(conversationId)
  if (existing === null || existing.holder !== holder || existing.expiresAt <= now) {
    throw new TurnLeaseLost(conversationId)
  }
}

export function expireLeases(handle: HermesStateHandle, nowSec?: number): { compression: number; turn: number } {
  return handle.expireLeases(nowSec ?? handle.now())
}

// ---------------------------------------------------------------------------
// R06: post-delete cleanup
// ---------------------------------------------------------------------------

export interface AfterSessionsRemovedOptions {
  reason: string
  sessionsDir?: string
  storeHome?: string
  onSessionDelete?: (payload: { sessionId: string; reason: string; deletedIds: string[] }) => void | Promise<void>
  primary?: string
}

export interface AfterSessionsRemovedReport {
  removedFiles: string[]
  committedIds: string[]
}

export async function afterSessionsRemoved(
  handle: HermesStateHandle | null,
  removedIds: readonly string[],
  opts: AfterSessionsRemovedOptions,
): Promise<AfterSessionsRemovedReport> {
  const ids = [...new Set(removedIds.filter((id) => typeof id === "string" && id !== ""))].sort()
  const removedFiles: string[] = []
  try {
    if (ids.length > 0 && opts.onSessionDelete !== undefined) {
      try {
        await opts.onSessionDelete({ sessionId: opts.primary !== undefined && ids.includes(opts.primary) ? opts.primary : ids[0]!, reason: opts.reason, deletedIds: ids })
      } catch {
        // Hook dispatch is fail-open and never blocks cleanup.
      }
    }
    if (handle !== null && opts.storeHome !== undefined && opts.storeHome !== "") {
      const candidates: string[] = []
      for (const subdir of ["spillover", "cache/pruned"]) {
        const dir = join(opts.storeHome, subdir)
        if (!existsSync(dir)) continue
        try {
          for (const name of readdirSync(dir)) candidates.push(name)
        } catch {
          // Unknown reference set for a directory: keep its files.
        }
      }
      if (candidates.length > 0) {
        try {
          const referenced = handle.referencedSpilloverNames(candidates)
          for (const name of candidates) {
            if (referenced.has(name)) continue
            for (const subdir of ["spillover", "cache/pruned"]) {
              const target = join(opts.storeHome, subdir, name)
              if (existsSync(target)) {
                try {
                  rmSync(target, { force: true })
                  removedFiles.push(target)
                } catch {
                  // stays a candidate for the next pass
                }
              }
            }
          }
        } catch {
          // Reference scan failed: keep every file.
        }
      }
    }
  } finally {
    if (opts.sessionsDir !== undefined && opts.sessionsDir !== "" && ids.length > 0 && existsSync(opts.sessionsDir)) {
      let entries: string[] = []
      try {
        entries = readdirSync(opts.sessionsDir)
      } catch {
        entries = []
      }
      for (const id of ids) {
        const names = new Set<string>([`${id}.json`, `${id}.jsonl`, `session_${id}.json`])
        for (const entry of entries) {
          if (entry.startsWith(`request_dump_${id}_`) && entry.endsWith(".json")) names.add(entry)
        }
        for (const name of names) {
          const target = join(opts.sessionsDir, name)
          if (existsSync(target)) {
            try {
              rmSync(target, { force: true })
              removedFiles.push(target)
            } catch {
              // Filesystem hiccup never blocks the store operation.
            }
          }
        }
      }
    }
  }
  return { removedFiles, committedIds: ids }
}

// ---------------------------------------------------------------------------
// R04/R05: retention sweeps and VACUUM
// ---------------------------------------------------------------------------

export interface RetentionSweepOptions {
  nowSec?: number
  idleDays?: number
  retentionDays?: number
  sessionsDir?: string
  storeHome?: string
  onSessionDelete?: AfterSessionsRemovedOptions["onSessionDelete"]
  vacuumEnabled?: boolean
  vacuumBlockers?: readonly string[]
  maintenanceLockHeld?: boolean
}

export interface RetentionSweepReport {
  skipped: boolean
  skipReason?: string
  archived: number
  pruned: number
  reapedOpenEmpty: number
  closed: number
  vacuumed: boolean
  freelistRatio?: number | null
  vacuumSkippedHolders?: number
  error?: string
}

function metaSeconds(handle: HermesStateHandle, key: string): number | null {
  const raw = handle.metaGet(key)
  if (raw === null || raw === "") return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

function lastActivityOf(row: Record<string, unknown>): number {
  const last = typeof row["last_activity_at"] === "number" ? (row["last_activity_at"] as number) : null
  const ended = typeof row["ended_at"] === "number" ? (row["ended_at"] as number) : null
  const started = typeof row["started_at"] === "number" ? (row["started_at"] as number) : 0
  return last ?? ended ?? started
}

export function runAutoArchive(handle: HermesStateHandle, opts: RetentionSweepOptions = {}): { skipped: boolean; archived: number; error?: string } {
  try {
    const now = opts.nowSec ?? handle.now()
    const last = metaSeconds(handle, "last_auto_archive")
    if (last !== null && now - last < SWEEP_THROTTLE_HOURS * 3600) return { skipped: true, archived: 0 }
    const idleDays = opts.idleDays ?? AUTO_ARCHIVE_IDLE_DAYS
    if (idleDays === null || idleDays === undefined || !Number.isFinite(idleDays)) return { skipped: true, archived: 0 }
    const cutoff = now - idleDays * 86400
    const sessions = handle.listSessions({ limit: 100000 })
    const ids = new Set(sessions.map((s) => String(s["id"] ?? "")))
    const hasChild = new Set<string>()
    for (const row of sessions) {
      const parent = typeof row["parent_session_id"] === "string" ? (row["parent_session_id"] as string) : null
      if (parent !== null && parent !== "") hasChild.add(parent)
    }
    const tipIds: string[] = []
    for (const row of sessions) {
      const id = String(row["id"] ?? "")
      if (id === "" || hasChild.has(id)) continue
      if (Number(row["pinned"] ?? 0) === 1) continue
      if (Number(row["archived"] ?? 0) === 1) continue
      if (lastActivityOf(row) <= cutoff) tipIds.push(id)
    }
    for (const tip of tipIds) {
      const lineage = handle.lineageSessionIds(tip)
      handle.setSessionArchived(lineage, true, true)
    }
    handle.metaSet("last_auto_archive", String(now))
    return { skipped: false, archived: tipIds.length }
  } catch (error) {
    return { skipped: false, archived: 0, error: error instanceof Error ? error.message : String(error) }
  }
}

function neverTouched(source: string | null): boolean {
  return source !== null && (NEVER_TOUCHED_SOURCES as readonly string[]).includes(source)
}

export function runAutoPruneAndVacuum(handle: HermesStateHandle, opts: RetentionSweepOptions = {}): RetentionSweepReport {
  const report: RetentionSweepReport = { skipped: false, archived: 0, pruned: 0, reapedOpenEmpty: 0, closed: 0, vacuumed: false }
  try {
    const retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS
    if (retentionDays === null || retentionDays === undefined || !Number.isFinite(retentionDays) || retentionDays < 0) {
      report.skipped = true
      report.skipReason = "retention_days_invalid"
      return report
    }
    if (opts.maintenanceLockHeld === true) {
      report.skipped = true
      report.skipReason = "maintenance_lock_held"
      return report
    }
    const now = opts.nowSec ?? handle.now()
    const lastPrune = metaSeconds(handle, "last_auto_prune")
    if (lastPrune !== null && now - lastPrune < SWEEP_THROTTLE_HOURS * 3600) {
      report.skipped = true
      report.skipReason = "throttled"
      return report
    }
    const cutoff = now - retentionDays * 86400
    const sessions = handle.listSessions({ limit: 100000 })
    const pruneIds: string[] = []
    for (const row of sessions) {
      if (row["ended_at"] === null || row["ended_at"] === undefined) continue
      if (Number(row["pinned"] ?? 0) === 1) continue
      if (neverTouched(typeof row["source"] === "string" ? (row["source"] as string) : null)) continue
      const endedAt = typeof row["ended_at"] === "number" ? (row["ended_at"] as number) : 0
      if (lastActivityOf(row) <= cutoff && endedAt <= cutoff) pruneIds.push(String(row["id"] ?? ""))
    }
    const deleted = handle.deleteSessions(pruneIds)
    report.pruned = deleted.length
    void afterSessionsRemoved(handle, deleted, {
      reason: "prune",
      sessionsDir: opts.sessionsDir,
      storeHome: opts.storeHome,
      onSessionDelete: opts.onSessionDelete,
    }).catch(() => undefined)

    // Reap stale open-empty fire-driven rows.
    const emptyIds: string[] = []
    for (const row of sessions) {
      const source = typeof row["source"] === "string" ? (row["source"] as string) : ""
      if (!(STALE_OPEN_EMPTY_SOURCES as readonly string[]).includes(source)) continue
      if (row["ended_at"] !== null && row["ended_at"] !== undefined) continue
      if (Number(row["pinned"] ?? 0) === 1) continue
      if (typeof row["title"] === "string" && (row["title"] as string).trim() !== "") continue
      if (Number(row["message_count"] ?? 0) > 0) continue
      const started = typeof row["started_at"] === "number" ? (row["started_at"] as number) : 0
      if (started > now - STALE_OPEN_EMPTY_MIN_AGE_S) continue
      if (lastActivityOf(row) > now - STALE_OPEN_EMPTY_MIN_AGE_S) continue
      emptyIds.push(String(row["id"] ?? ""))
    }
    const reaped = emptyIds.length > 0 ? handle.deleteSessions(emptyIds) : []
    report.reapedOpenEmpty = reaped.length
    if (reaped.length > 0) {
      void afterSessionsRemoved(handle, reaped, {
        reason: "prune",
        sessionsDir: opts.sessionsDir,
        storeHome: opts.storeHome,
        onSessionDelete: opts.onSessionDelete,
      }).catch(() => undefined)
    }

    // Close orphaned open rows of state-owned sources.
    const closeIds: string[] = []
    for (const row of sessions) {
      const source = typeof row["source"] === "string" ? (row["source"] as string) : ""
      if (!(AUTO_PRUNE_STALE_OPEN_SOURCES as readonly string[]).includes(source)) continue
      if (row["ended_at"] !== null && row["ended_at"] !== undefined) continue
      if (Number(row["pinned"] ?? 0) === 1) continue
      if (lastActivityOf(row) > cutoff) continue
      closeIds.push(String(row["id"] ?? ""))
    }
    for (const id of closeIds) {
      handle.closeSession(id, now, ORPHAN_REAP_END_REASON)
    }
    report.closed = closeIds.length

    const freed = report.pruned + report.reapedOpenEmpty
    const lastVacuum = metaSeconds(handle, "last_vacuum")
    const vacuumDue = lastVacuum === null || now - lastVacuum >= MIN_VACUUM_INTERVAL_DAYS * 86400
    if (opts.vacuumEnabled === true && freed > 0 && vacuumDue) {
      const ratio = handle.freelistRatio()
      report.freelistRatio = ratio
      const blockers = opts.vacuumBlockers ?? []
      if (blockers.length > 0) {
        report.vacuumSkippedHolders = blockers.length
      } else if (ratio === null || ratio > AUTO_VACUUM_MIN_FREELIST_RATIO) {
        try {
          handle.vacuum()
          report.vacuumed = true
          handle.metaSet("last_vacuum", String(now))
        } catch {
          // A failed VACUUM leaves the prune result standing.
        }
      }
    }
    handle.metaSet("last_auto_prune", String(now))
    return report
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error)
    return report
  }
}

export function runRetentionSweep(handle: HermesStateHandle, opts: RetentionSweepOptions = {}): RetentionSweepReport & { archiveError?: string } {
  const archive = runAutoArchive(handle, opts)
  const prune = runAutoPruneAndVacuum(handle, opts)
  return { ...prune, archived: archive.archived, ...(archive.error !== undefined ? { archiveError: archive.error } : {}) }
}

/** Daemon drive function: the daemon tick calls drive.tick() (lead wires). */
export function createRetentionDriver(handle: HermesStateHandle, opts: RetentionSweepOptions = {}): { tick: () => RetentionSweepReport & { archiveError?: string } } {
  return {
    tick: () => runRetentionSweep(handle, opts),
  }
}

// ---------------------------------------------------------------------------
// R07: compacted visibility + prune rewrite
// ---------------------------------------------------------------------------

export type MessageVisibilityView = "live" | "archived" | "rewound" | "all"

export function listMessagesByView(
  handle: HermesStateHandle,
  sessionId: string,
  view: MessageVisibilityView,
): Array<Record<string, unknown>> {
  const all = handle.listMessages(sessionId, { view: "all", limit: 100000 })
  if (view === "live") return all.filter((r) => Number(r["active"] ?? 1) === 1 && Number(r["compacted"] ?? 0) === 0)
  if (view === "archived") return all.filter((r) => Number(r["compacted"] ?? 0) === 1)
  if (view === "rewound") return all.filter((r) => Number(r["active"] ?? 1) === 0 && Number(r["compacted"] ?? 0) === 0)
  return all
}

export function supersededOriginals(handle: HermesStateHandle, sessionId: string): Array<Record<string, unknown>> {
  return handle
    .listMessages(sessionId, { view: "rewound", limit: 100000 })
    .filter((row) => {
      const uid = typeof row["message_uid"] === "string" ? (row["message_uid"] as string) : null
      if (uid === null || uid === "") return false
      const all = handle.listMessages(sessionId, { view: "all", limit: 100000 })
      return all.some((twin) => {
        if (Number(twin["id"] ?? 0) === Number(row["id"] ?? -1)) return false
        if (twin["message_uid"] !== uid) return false
        const active = Number(twin["active"] ?? 0)
        const compacted = Number(twin["compacted"] ?? 0)
        return (active === 1 || compacted === 1) && twin["content"] !== row["content"]
      })
    })
}

export function pruneRewriteMessages(
  handle: HermesStateHandle,
  sessionId: string,
  rewrites: readonly { messageId: number; content?: string | null; apiContent?: string | null }[],
): void {
  handle.pruneRewrite(sessionId, rewrites)
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesRetentionFeatureDeps extends RetentionSweepOptions {
  summarize?: TrajectorySummarizer
}

export function parseHermesRetentionConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesRetentionFeature(deps: HermesRetentionFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-retention",
    apiVersion: 1,
    provides: ["hermes-retention"],
    configSchema: { parse: parseHermesRetentionConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        compressTrajectory: (messages: readonly TrajectoryMessage[], opts: CompressTrajectoryOptions = {}) =>
          compressTrajectory(messages, { summarize: deps.summarize, ...opts }),
        checkpointBeforeCompress,
        acquireCompressionLock: (handle: HermesStateHandle, sessionId: string, holder: string, ttl: number) =>
          acquireCompressionLock(handle, sessionId, holder, ttl),
        releaseCompressionLock,
        acquireTurnLease: (handle: HermesStateHandle, conversationId: string, holder: string, ttl: number) =>
          acquireTurnLease(handle, conversationId, holder, ttl),
        releaseTurnLease,
        runSweep: (handle: HermesStateHandle, opts: RetentionSweepOptions = {}) => runRetentionSweep(handle, { ...deps, ...opts }),
        drive: (handle: HermesStateHandle, opts: RetentionSweepOptions = {}) => createRetentionDriver(handle, { ...deps, ...opts }),
        afterSessionsRemoved,
        listByView: listMessagesByView,
        supersededOriginals,
        pruneRewrite: pruneRewriteMessages,
      }
      ctx.services.set("hermes-retention", service)
      ctx.log("hermes-retention ready", {})
      return {}
    },
  })
}
