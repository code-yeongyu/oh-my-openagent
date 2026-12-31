import { join } from "node:path"

import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { keptNotesFolder, type ReservedRun } from "@oh-my-opencode/memory-core"

import type { ReflectionCompletionRecord } from "./completion"
import { readRunJson } from "./run-artifacts"
import type { DurableFinalizationDecision, RunFinalizationContext } from "./run-finalization-types"
import type { ReservationRunLedger } from "./reservation-run-ledger"

export interface CompletionIdentity {
  readonly category: string
  readonly conversationIds: readonly string[]
}

export async function resolveCompletionIdentity(
  runDir: string,
  current: ReservationRunLedger,
  active: ReservedRun | undefined,
  existing: ReflectionCompletionRecord | null,
): Promise<CompletionIdentity> {
  const category = current.category ?? existing?.category
  const conversationIds =
    current.conversationIds ??
    (active?.runId === current.runId ? active.request.conversationIds : undefined) ??
    existing?.conversationIds ??
    (await readLegacyConversationIds(runDir))
  if (category === undefined || conversationIds === undefined) {
    throw new Error(`Reflection completion identity unavailable for ${current.runId}`)
  }
  return { category, conversationIds }
}

export function ledgerCompletionRecord(input: {
  readonly context: RunFinalizationContext
  readonly current: ReservationRunLedger
  readonly decision: DurableFinalizationDecision
  readonly identity: CompletionIdentity
  readonly finishedAt: string
  readonly consecutiveFailures: number
  readonly staleDreamCount?: number
  readonly notifyDirtyParent?: boolean
}): ReflectionCompletionRecord {
  const { current, decision, finishedAt } = input
  const retainedFolder = keptNotesFolder(current.runId)
  return {
    schemaVersion: 1,
    ...(input.notifyDirtyParent ? { notifyDirtyParent: true } : {}),
    ...(existsSync(join(input.context.identity.paths.repo, retainedFolder)) ? { retainedFolder } : {}),
    runId: current.runId,
    identity: input.context.identity.id,
    category: input.identity.category,
    ...(current.model === undefined ? {} : { model: current.model }),
    ...(current.thinking === undefined ? {} : { thinking: current.thinking }),
    conversationIds: input.identity.conversationIds,
    trigger: current.trigger,
    ...(current.origin === undefined ? {} : { origin: current.origin }),
    outcome: decision.outcome,
    ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    ...(decision.detail === undefined ? {} : { detail: decision.detail }),
    startedAt: current.startedAt,
    finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(current.startedAt)),
    ...(decision.outcome === "merged" && decision.integrationSha !== undefined
      ? { mergedCommitSha: decision.integrationSha }
      : {}),
    ...(current.validatedChangedPaths === undefined ? {} : { filesChanged: current.validatedChangedPaths.length }),
    ...(decision.droppedCount === undefined ? {} : { droppedCount: decision.droppedCount }),
    ...(decision.droppedPaths === undefined ? {} : { droppedPaths: decision.droppedPaths }),
    ...(decision.dropReason === undefined ? {} : { dropReason: decision.dropReason }),
    consecutiveFailures: input.consecutiveFailures,
    ...(input.staleDreamCount ? { staleDreamCount: input.staleDreamCount } : {}),
    ...(current.launcher === undefined ? {} : { launcher: current.launcher }),
    delivery: { status: "pending" },
  }
}

async function readLegacyConversationIds(runDir: string): Promise<readonly string[] | undefined> {
  try {
    const payload = await readRunJson<Record<string, unknown>>(join(runDir, "transcript-payload.json"))
    const request = payload.request
    if (request === null || typeof request !== "object" || Array.isArray(request)) return undefined
    const ids = (request as Record<string, unknown>).conversationIds
    return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : undefined
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}
