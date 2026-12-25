// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/memory_manager.py
// on_pre_compress checkpoint (v1 best-effort legacy, v2 fail-closed),
// agent/conversation_compression*.py + agent/turn_context_compaction.py
// (compression orchestration, cooldown/streak accounting,
// memory_context kwarg sanitization), trajectory_compressor.py
// (offline region selection, delegated to W3 hermes-retention).
// W4 rows H013 (S1-L13 in-loop compression hooks, orchestration half)
// and the P01 rebuild signal into hermes-prompt-assembly. The host
// compacting slot stays lead-owned kernel wiring: bindHermesCompactionSlot
// returns the handler-shaped object the v2 adapter consumes.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { redactTextForEgress, type MemoryManager } from "./hermes-memory-providers.ts"
import {
  CompressionCheckpointRefused,
  TrajectorySummarizerMissing,
  acquireCompressionLock,
  checkpointBeforeCompress,
  compressTrajectory,
  releaseCompressionLock,
  validateCompressionPublish,
  type TrajectoryMessage,
  type TrajectorySummarizer,
} from "./hermes-retention.ts"
import { CompressionBusy, type HermesStateHandle } from "./hermes-state-db.ts"

export const HERMES_COMPACTION_LOCK_TTL_SECONDS = 300
export const HERMES_COMPACTION_FAILURE_COOLDOWN_SECONDS = 300

/** Strips memory-context fences and provider-egress secrets from a checkpoint/memory_context kwarg. */
export function sanitizeHermesMemoryContextKwarg(text: string): string {
  const unfenced = text.replace(/<memory-context>[\s\S]*?<\/memory-context>/g, "").trim()
  return redactTextForEgress(unfenced)
}

export class HermesCheckpointIgnoredWarner {
  private readonly warned = new Set<string>()
  /** Warn-once per engine when an engine ignores the pre-compress checkpoint. */
  note(engine: string, incorporated: boolean, log: (msg: string) => void): boolean {
    if (incorporated) return false
    if (this.warned.has(engine)) return false
    this.warned.add(engine)
    log(`compression engine '${engine}' ignored the pre-compress checkpoint; evidence was not incorporated`)
    return true
  }
}

export interface HermesPromptRebuildSignal {
  type: "compression"
  sessionId: string
  epoch: number
}

export interface HermesCompactionDeps {
  handle: HermesStateHandle
  sessionId: string
  holder: string
  /** W3 memory manager; absent means the v2 checkpoint cannot run (fail-closed). */
  manager?: MemoryManager
  /** Exact-name summarizer dep for the trajectory compressor. */
  summarize?: TrajectorySummarizer
  /** v1 legacy checkpoint mode: best-effort evidence, never blocks compaction. Default false (v2 fail-closed). */
  legacyBestEffort?: boolean
  nowSec?: () => number
  lockTtlSeconds?: number
  cooldownSeconds?: number
  targetMaxTokens?: number
  protectLastTurns?: number
  /** Prompt-cache invalidation hook (lead wires hermes-prompt-assembly here). */
  onPromptRebuild?: (signal: HermesPromptRebuildSignal) => void
  log?: (msg: string) => void
}

export type HermesCompactionResult =
  | { ok: true; compressed: boolean; stillOverLimit: boolean; turnsRemoved: number; checkpointChars: number; promptRebuild: HermesPromptRebuildSignal; failureStreak: number }
  | { ok: false; code: string; error: string; transcriptKept: true; failureStreak: number; promptRebuild?: undefined }

const failureStreaks = new Map<string, number>()
const ignoredWarner = new HermesCheckpointIgnoredWarner()

export function hermesCompactionFailureStreak(sessionId: string): number {
  return failureStreaks.get(sessionId) ?? 0
}

function rowToTrajectory(row: Record<string, unknown>): TrajectoryMessage {
  const role = typeof row["role"] === "string" ? row["role"] : "user"
  const content = typeof row["content"] === "string" ? row["content"] : ""
  return { role, content }
}

/**
 * Fail-closed compaction orchestration: acquire the compression lease,
 * run the v2 pre-compress checkpoint (empty evidence or a manager
 * error keeps the transcript untouched), compress the middle region,
 * validate the publish lease, then rewrite the region in state-db.
 * Any failure sets the session cooldown + streak and releases the
 * lease with the transcript intact.
 */
export async function runHermesCompaction(deps: HermesCompactionDeps): Promise<HermesCompactionResult> {
  const { handle, sessionId, holder } = deps
  const now = deps.nowSec ?? (() => handle.now())
  const log = deps.log ?? (() => undefined)
  const fail = (code: string, error: string): HermesCompactionResult => {
    const streak = (failureStreaks.get(sessionId) ?? 0) + 1
    failureStreaks.set(sessionId, streak)
    try {
      handle.setCompressionCooldown(sessionId, now() + (deps.cooldownSeconds ?? HERMES_COMPACTION_FAILURE_COOLDOWN_SECONDS), error)
    } catch {
      log(`compaction cooldown write failed for ${sessionId}`)
    }
    return { ok: false, code, error, transcriptKept: true, failureStreak: streak }
  }

  let leaseHeld = false
  try {
    acquireCompressionLock(handle, sessionId, holder, deps.lockTtlSeconds ?? HERMES_COMPACTION_LOCK_TTL_SECONDS, now())
    leaseHeld = true
  } catch (error) {
    if (error instanceof CompressionBusy) return fail("compression_busy", error.message)
    throw error
  }

  try {
    const rows = handle.listMessages(sessionId, { limit: 100000 })
    const evidenceRows = rows.map((r) => ({ role: String(r["role"] ?? ""), content: String(r["content"] ?? "") }))
    let checkpoint = ""
    if (deps.manager === undefined) {
      if (deps.legacyBestEffort !== true) {
        return fail("checkpoint_manager_missing", "compaction refused: no memoryManager dependency was provided, so the v2 pre-compress checkpoint cannot run (fail-closed); transcript kept")
      }
    } else {
      try {
        checkpoint = sanitizeHermesMemoryContextKwarg(await checkpointBeforeCompress(deps.manager, evidenceRows, { requireCheckpoint: deps.legacyBestEffort !== true }))
      } catch (error) {
        if (error instanceof CompressionCheckpointRefused) return fail("checkpoint_refused", error.message)
        return fail("checkpoint_refused", error instanceof Error ? error.message : String(error))
      }
    }
    const messages = rows.map(rowToTrajectory)
    let compressed
    try {
      compressed = await compressTrajectory(messages, {
        summarize: deps.summarize,
        ...(deps.targetMaxTokens !== undefined ? { targetMaxTokens: deps.targetMaxTokens } : {}),
        ...(deps.protectLastTurns !== undefined ? { protectLastTurns: deps.protectLastTurns } : {}),
      })
    } catch (error) {
      if (error instanceof TrajectorySummarizerMissing) return fail("summarizer_missing", error.message)
      return fail("compression_failed", error instanceof Error ? error.message : String(error))
    }
    validateCompressionPublish(handle, sessionId, holder, now())
    if (compressed.compressed && compressed.region !== null) {
      const regionRows = rows.slice(compressed.region.start, compressed.region.until)
      const summaryRow = regionRows[0]
      const summaryRowText = compressed.messages[compressed.region.start]?.["content"] ?? compressed.messages[compressed.region.start]?.["value"]
      const summaryText = typeof summaryRowText === "string" ? summaryRowText : undefined
      if (summaryRow !== undefined) {
        const rewrites = regionRows.map((row, i) => ({
          messageId: Number(row["id"]),
          content: i === 0 ? (summaryText ?? "") : "",
        }))
        handle.pruneRewrite(sessionId, rewrites)
      }
    }
    failureStreaks.set(sessionId, 0)
    try {
      handle.setCompressionCooldown(sessionId, null, null)
    } catch {
      log(`compaction cooldown clear failed for ${sessionId}`)
    }
    const signal: HermesPromptRebuildSignal = { type: "compression", sessionId, epoch: now() }
    deps.onPromptRebuild?.(signal)
    return {
      ok: true,
      compressed: compressed.compressed,
      stillOverLimit: compressed.stillOverLimit,
      turnsRemoved: compressed.turnsRemoved,
      checkpointChars: checkpoint.length,
      promptRebuild: signal,
      failureStreak: 0,
    }
  } finally {
    if (leaseHeld) {
      try {
        releaseCompressionLock(handle, sessionId, holder)
      } catch {
        log(`compaction lock release failed for ${sessionId}`)
      }
    }
  }
}

/** Records whether a compression engine incorporated the checkpoint; warns once when it did not. */
export function noteHermesCheckpointOutcome(engine: string, incorporated: boolean, log: (msg: string) => void): boolean {
  return ignoredWarner.note(engine, incorporated, log)
}

export interface HermesCompactionSlotHandler {
  slot: "session.compacting"
  handler: (input: unknown, output: { context: string[] }) => Promise<void>
}

/**
 * Host compacting-slot adapter shape for the lead (kernel v2-adapter
 * wiring stays kernel-owned): registering {slot:"session.compacting",
 * handler} in boot produces, on each host compaction event, a context
 * string carrying the checkpoint evidence summary for the session.
 * The handler never edits the transcript itself besides the
 * fail-closed prune rewrite inside runHermesCompaction.
 */
export function bindHermesCompactionSlot(deps: Omit<HermesCompactionDeps, "sessionId" | "holder"> & { holder?: string }): HermesCompactionSlotHandler {
  const holder = deps.holder ?? "hermes-compaction-slot"
  return {
    slot: "session.compacting",
    handler: async (input: unknown, output: { context: string[] }) => {
      const sessionId = input !== null && typeof input === "object" && typeof (input as Record<string, unknown>)["sessionID"] === "string"
        ? ((input as Record<string, unknown>)["sessionID"] as string)
        : ""
      if (sessionId === "") return
      const result = await runHermesCompaction({ ...deps, sessionId, holder })
      if (result.ok) {
        output.context.push(`Hermes compaction checkpoint (${result.checkpointChars} chars) applied for session ${sessionId}; prompt tiers rebuilt.`)
      } else {
        output.context.push(`Hermes compaction refused for session ${sessionId} (${result.code}); transcript kept intact.`)
      }
    },
  }
}

export function parseHermesCompactionConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

export interface HermesCompactionFeatureDeps {
  manager?: MemoryManager
  summarize?: TrajectorySummarizer
}

/**
 * hermes-compaction microlith (services-only, zero tools).
 * Provides `hermes-compaction`: the fail-closed orchestrator and the
 * slot binder the lead wires into the kernel compacting slot.
 */
export function createHermesCompactionFeature(deps: HermesCompactionFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-compaction",
    apiVersion: 1,
    provides: ["hermes-compaction"],
    configSchema: { parse: parseHermesCompactionConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        run: (input: { handle: HermesStateHandle; sessionId: string; holder?: string }) =>
          runHermesCompaction({ handle: input.handle, sessionId: input.sessionId, holder: input.holder ?? "hermes-compaction", manager: deps.manager, summarize: deps.summarize }),
        bindSlot: (input: { handle: HermesStateHandle }) => bindHermesCompactionSlot({ handle: input.handle, manager: deps.manager, summarize: deps.summarize }),
        sanitizeMemoryContextKwarg: sanitizeHermesMemoryContextKwarg,
      }
      ctx.services.set("hermes-compaction", service)
      ctx.log("hermes-compaction ready", {})
      return {}
    },
  })
}
