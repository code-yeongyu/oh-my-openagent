import { readDreamState, type CapturedConversation, type DreamOrigin } from "@oh-my-opencode/memory-core"

import type { LoadedConversation } from "./dream-selector"
import { loadMemoryCommandsRuntime } from "./commands/runtime-loader"
import { evaluateDreamGates, type DreamTriggerSettings } from "./dream-trigger-gates"
import { systemTreeId } from "./dream-trigger-budget"
import type { DreamFireOutcome, DreamTriggerSession, ManualDreamRequest } from "./dream-trigger"

export async function fireDream(input: {
  readonly session: DreamTriggerSession
  readonly origin: DreamOrigin
  readonly settings: DreamTriggerSettings
  readonly request: ManualDreamRequest & {
    readonly signal?: AbortSignal
    readonly deadlineAt?: number
  }
  readonly now: () => number
  readonly isStopping?: () => boolean
  readonly warnLaunchFailure: (error: unknown) => void
  readonly loadConversations?: (transcriptsDir: string) => Promise<readonly LoadedConversation[]>
  /** The dream selection; it ships in the memory commands sidecar and loads only when a fire needs it. */
  readonly loadSelection?: typeof loadMemoryCommandsRuntime
}): Promise<DreamFireOutcome> {
  const { session, origin, settings, request, now } = input
  const shouldLoadConversations = origin !== "pressure" && request.conversationIds === undefined
  const loadSelection = input.loadSelection ?? loadMemoryCommandsRuntime
  const loadConversations =
    input.loadConversations ??
    (async (transcriptsDir: string) =>
      (await loadSelection()).loadConversations(transcriptsDir, Math.max(settings.autoSelectMax * 4, 8)))
  let loadedConversations: readonly LoadedConversation[] | undefined
  const getLoadedConversations = async (): Promise<readonly LoadedConversation[]> => {
    loadedConversations ??= await loadConversations(session.identityPaths.transcripts)
    return loadedConversations
  }
  const expired = () => isAborted(request.signal) || (request.deadlineAt !== undefined && now() >= request.deadlineAt)
  const stopped = () => expired() || input.isStopping?.() === true
  if (stopped()) return { fired: false, rejection: "aborted" }
  let state: ReturnType<typeof readDreamState> | undefined
  const dreamState = () => (state ??= readDreamState(session.identityPaths.runtime))
  const decision = await evaluateDreamGates(origin, settings, {
    nowMs: now(),
    lastDreamAtMs: async () => (await dreamState()).lastDreamAtMs,
    pressureMissUnchanged: async () => {
      const previous = (await dreamState()).lastPressureMissTree
      return previous !== undefined && previous === (await systemTreeId(session.identityPaths.repo, "HEAD"))
    },
    unreflectedBytes: async () => {
      if (!shouldLoadConversations) return 0
      return (await loadSelection()).computeUnreflectedVolumeFast({
        transcriptsDir: session.identityPaths.transcripts,
        currentConversationId: session.conversationId,
        autoSelectMax: settings.autoSelectMax,
        autoSelectMaxBytes: settings.autoSelectMaxChars,
        now: () => new Date(now()),
      })
    },
  })
  if (!decision.allowed) return { fired: false, rejection: decision.rejection }
  if (stopped()) return { fired: false, rejection: "aborted" }
  // Pressure is re-checked on every settled turn (#15054). A run already in flight settles first and the
  // next turn re-checks, so queueing behind it would only merge a redundant dream into the pending slot.
  if (origin === "pressure") {
    const reservation = await session.store.readState()
    if (reservation.active !== undefined || reservation.pending !== undefined)
      return { fired: false, rejection: "run_in_flight" }
  }
  const selected =
    origin === "pressure"
      ? []
      : request.conversationIds === undefined
        ? (await loadSelection()).selectLoadedConversations(
            await getLoadedConversations(),
            {
              transcriptsDir: session.identityPaths.transcripts,
              currentConversationId: session.conversationId,
              autoSelectMax: settings.autoSelectMax,
              autoSelectMaxBytes: settings.autoSelectMaxChars,
              now: () => new Date(now()),
            },
            { ...(request.focus === undefined ? {} : { focus: request.focus }) },
          ).conversationIds
        : request.conversationIds
  if (stopped()) return { fired: false, rejection: "aborted" }
  const conversationIds: string[] = []
  const snapshots: CapturedConversation[] = []
  for (const conversationId of selected) {
    if (stopped()) return { fired: false, rejection: "aborted" }
    let snapshot
    try {
      snapshot = await (await session.getJournal(conversationId)).captureReflectionSnapshot(request.signal)
    } catch (error) {
      if (stopped()) return { fired: false, rejection: "aborted" }
      throw error
    }
    if (stopped()) return { fired: false, rejection: "aborted" }
    if (snapshot === null) continue
    conversationIds.push(conversationId)
    snapshots.push({ conversationId, snapshot })
  }
  if (origin !== "pressure" && conversationIds.length === 0)
    return { fired: false, rejection: "no_unreflected_content" }
  if (stopped()) return { fired: false, rejection: "aborted" }
  let result
  try {
    result = await session.store.tryReserve(
      {
        trigger: "dream",
        origin,
        conversationIds,
        snapshots,
        ...(request.focus === undefined ? {} : { focus: request.focus }),
        ...(request.targetDoc === undefined ? {} : { targetDoc: request.targetDoc }),
      },
      request.signal,
    )
  } catch (error) {
    if (stopped()) return { fired: false, rejection: "aborted" }
    throw error
  }
  if (input.isStopping?.() === true) {
    if (result.status === "active") await session.store.complete(result.run.runId, "failed", { deferPending: true })
    return { fired: false, rejection: "aborted" }
  }
  if (expired()) return { fired: false, rejection: "aborted" }
  if (result.status === "parked") return { fired: false, rejection: "parked" }
  if (result.status === "active") {
    try {
      session.launch(result.run)
    } catch (error: unknown) {
      input.warnLaunchFailure(error)
    }
  }
  return { fired: true, runId: result.run.runId, status: result.status }
}

/** Live read of the drain signal: AbortSignal.aborted mutates externally, so it is never narrowed. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}
