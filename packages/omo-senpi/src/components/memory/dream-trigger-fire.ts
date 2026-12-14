import type { CapturedConversation, DreamOrigin } from "@oh-my-opencode/memory-core"

import type { DreamUnreflectedHint, LoadedConversation } from "./dream-selector"
import { loadMemoryCommandsRuntime, type DreamSelectionRuntimeModule } from "./commands/runtime-loader"
import { evaluateDreamGates, readLastDreamAtMs, type DreamTriggerSettings } from "./dream-trigger-gates"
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
  readonly loadSelection?: () => Promise<DreamSelectionRuntimeModule>
}): Promise<DreamFireOutcome> {
  const { session, origin, settings, request, now } = input
  const shouldLoadConversations = origin !== "pressure" && request.conversationIds === undefined
  const automaticBacklogFallback = (origin === "idle" || origin === "shutdown") && request.conversationIds === undefined
  let unreflectedHints: readonly DreamUnreflectedHint[] | undefined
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
  const decision = await evaluateDreamGates(origin, settings, {
    nowMs: now(),
    lastDreamAtMs: () => readLastDreamAtMs(session.identityPaths.runtime),
    unreflectedBytes: async () => {
      if (!shouldLoadConversations) return 0
      const selection = await loadSelection()
      const scan = await selection.scanUnreflectedHints({
        transcriptsDir: session.identityPaths.transcripts,
        currentConversationId: session.conversationId,
        autoSelectMax: settings.autoSelectMax,
        autoSelectMaxBytes: settings.autoSelectMaxChars,
        now: () => new Date(now()),
      })
      unreflectedHints = scan.hints
      return scan.totalBytes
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
  const attempted = new Set<string>()
  const capture = async (ids: readonly string[]): Promise<void> => {
    for (const conversationId of ids) {
      if (stopped()) return
      attempted.add(conversationId)
      let snapshot
      try {
        snapshot = await (await session.getJournal(conversationId)).captureReflectionSnapshot(request.signal)
      } catch (error) {
        if (stopped()) return
        throw error
      }
      if (stopped()) return
      if (snapshot === null) continue
      conversationIds.push(conversationId)
      snapshots.push({ conversationId, snapshot })
    }
  }
  await capture(selected)
  if (stopped()) return { fired: false, rejection: "aborted" }
  // A recent-only shortlist can miss the backlog the volume gate just proved (up to one journal
  // behind the whole window). One bounded re-read of hinted, un-attempted journals keeps that fire
  // from reporting empty while never turning a normal fire into a full identity scan.
  if (
    automaticBacklogFallback &&
    conversationIds.length === 0 &&
    unreflectedHints !== undefined &&
    unreflectedHints.length > 0
  ) {
    const selection = await loadSelection()
    const fallback = await selection.selectUnreflectedFallbackConversations(
      {
        transcriptsDir: session.identityPaths.transcripts,
        currentConversationId: session.conversationId,
        autoSelectMax: settings.autoSelectMax,
        autoSelectMaxBytes: settings.autoSelectMaxChars,
        now: () => new Date(now()),
      },
      unreflectedHints,
      [...attempted],
      { ...(request.focus === undefined ? {} : { focus: request.focus }) },
    )
    if (stopped()) return { fired: false, rejection: "aborted" }
    await capture(fallback.conversationIds)
    if (stopped()) return { fired: false, rejection: "aborted" }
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
