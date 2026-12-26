import type { ToolContextWithMetadata, OpencodeClient } from "./types"
import type { SessionMessage } from "./executor-types"
import { getTimingConfig, resolveSyncPollBudgetMs } from "./timing"
import { getTerminalSessionError, isSessionComplete } from "./sync-session-turns"
import { log } from "../../shared/logger"
import { normalizeSDKResponse } from "../../shared"
import { MIN_SESSION_GONE_POLLS } from "../../features/background-agent/session-existence"
import { formatDeletedSyncSessionError, isSyncSessionDeleted } from "./sync-session-existence"
import { latestAssistantText } from "./sync-session-latest-text"

export { isSessionComplete } from "./sync-session-turns"

const ACTIVE_SESSION_STATUSES = new Set(["busy", "retry", "running"])
const CHILD_WAKE_GRACE_MS = 5_000
const MAX_NON_ACTIVE_STATUS_STALENESS_POLLS = 10

function wait(milliseconds: number): Promise<void> {
  const sharedBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const typedArray = new Int32Array(sharedBuffer)
  const result = Atomics.waitAsync(typedArray, 0, 0, milliseconds)
  return result.async ? result.value.then(() => undefined) : Promise.resolve()
}

function abortSyncSession(client: OpencodeClient, sessionID: string, reason: string): void {
  log("[task] Aborting sync session", { sessionID, reason })
  void client.session
    .abort({
      path: { id: sessionID },
    })
    .catch((error: unknown) => {
      log("[task] Failed to abort sync session", { sessionID, reason, error: String(error) })
    })
}

function isActiveSessionStatus(status: { type: string } | undefined): boolean {
  return status !== undefined && ACTIVE_SESSION_STATUSES.has(status.type)
}

function hasMessagesAfterAnchor(
  messages: SessionMessage[],
  anchorMessageID: string | undefined,
  anchorMessageCount: number | undefined,
): boolean {
  if (anchorMessageID !== undefined) {
    const anchorIndex = messages.findIndex((message) => message.info?.id === anchorMessageID)
    return anchorIndex === -1 || anchorIndex < messages.length - 1
  }
  return anchorMessageCount === undefined || messages.length > anchorMessageCount
}

async function fetchSessionMessages(client: OpencodeClient, sessionID: string): Promise<SessionMessage[]> {
  const messagesResult = await client.session.messages({ path: { id: sessionID }, query: { limit: 100 } })
  const rawData = (messagesResult as { data?: unknown })?.data ?? messagesResult
  return Array.isArray(rawData) ? (rawData as SessionMessage[]) : []
}

const DEFAULT_MAX_ASSISTANT_TURNS = 300

export async function pollSyncSession(
  ctx: ToolContextWithMetadata,
  client: OpencodeClient,
  input: {
    sessionID: string
    agentToUse: string
    toastManager: { removeTask: (id: string) => void } | null | undefined
    taskId: string | undefined
    anchorMessageCount?: number
    anchorMessageID?: string
    /** Assistant turns after which a still-running child is aborted as a runaway loop; 0 means no cap. */
    maxAssistantTurns?: number
    hasActiveChildBackgroundTasks?: (sessionID: string) => boolean
    hasPendingParentWake?: (sessionID: string) => boolean
    childWakeGraceMs?: number
    /** Injectable clock (default Date.now). Tests drive a virtual clock so no poll result depends on wall time. */
    now?: () => number
    /** Injectable poll delay (default real timer wait). Tests advance the virtual clock here instead of sleeping. */
    sleep?: (ms: number) => Promise<void>
  },
  timeoutMs?: number,
): Promise<string | null> {
  const now = input.now ?? Date.now
  const sleep = input.sleep ?? wait
  const syncTiming = getTimingConfig()
  const maxPollTimeMs = Math.max(resolveSyncPollBudgetMs(timeoutMs), 50)
  const maxTurns = input.maxAssistantTurns ?? DEFAULT_MAX_ASSISTANT_TURNS
  const pollStart = now()
  let inactiveStart = pollStart
  let pollCount = 0
  let nonActivePollsSinceMessageFetch = 0
  let lastStatusRevision: string | undefined
  let hasFetchedNonActiveMessages = false
  let timedOut = false
  let consecutiveDeletedChecks = 0
  let assistantTurnCount = 0
  let lastSeenAssistantId: string | undefined
  let lastObservedAssistantId: string | undefined
  let lastObservedMessageCount: number | undefined
  const childSettleMs = input.childWakeGraceMs ?? CHILD_WAKE_GRACE_MS
  let childWaitAssistantId: string | undefined
  let childSettleStartedAt = 0
  // A sync subagent can end its turn and then be re-woken by a parent-wake
  // notification once its background children finish. The task is only truly done
  // when no direct child work remains AND no wake is queued/in-flight for this
  // session. (Direct children only: a grandchild's completion wake is addressed to
  // its immediate parent, never to this session, so gating on grandchildren would
  // block on continuations this session can never receive.)
  // hasPendingParentWake bridges the notification dispatch window (debounce + queue +
  // promptAsync gate), which routinely exceeds a fixed grace; the settle window then
  // covers only the sub-second gap between a child reaching terminal status and the
  // wake being enqueued. Once a new turn appears the assistant id changes and we stop
  // waiting to evaluate it. The outer inactivity timeout remains the safety bound.
  const isAwaitingChildContinuation = (currentAssistantId: string | undefined): boolean => {
    const continuationOwed =
      (input.hasActiveChildBackgroundTasks?.(input.sessionID) ?? false) ||
      (input.hasPendingParentWake?.(input.sessionID) ?? false)
    if (continuationOwed) {
      childWaitAssistantId = currentAssistantId
      childSettleStartedAt = 0
      return true
    }
    if (childWaitAssistantId === undefined || currentAssistantId !== childWaitAssistantId) {
      return false
    }
    childSettleStartedAt ||= now()
    return now() - childSettleStartedAt < childSettleMs
  }

  log("[task] Starting poll loop", { sessionID: input.sessionID, agentToUse: input.agentToUse, maxTurns })

  while (true) {
    const inactiveElapsedMs = now() - inactiveStart
    if (inactiveElapsedMs >= maxPollTimeMs) {
      timedOut = true
      break
    }

    if (ctx.abort?.aborted) {
      let finalMessages: SessionMessage[] | null = null
      const abortFetchAttempts = 3
      for (let attempt = 1; attempt <= abortFetchAttempts; attempt++) {
        try {
          finalMessages = await fetchSessionMessages(client, input.sessionID)
          break
        } catch (error) {
          const errorMessage = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
          log("[task] Final messages fetch failed after abort, retrying", {
            sessionID: input.sessionID,
            attempt,
            maxAttempts: abortFetchAttempts,
            error: errorMessage,
          })
          if (attempt < abortFetchAttempts) {
            await sleep(syncTiming.POLL_INTERVAL_MS)
          }
        }
      }

      if (finalMessages) {
        const hasNewMessages = hasMessagesAfterAnchor(finalMessages, input.anchorMessageID, input.anchorMessageCount)
        if (hasNewMessages && isSessionComplete(finalMessages)) {
          log("[task] Abort detected after session already completed", { sessionID: input.sessionID })
          return null
        }
      }

      log("[task] Aborted by user", { sessionID: input.sessionID })
      abortSyncSession(client, input.sessionID, "parent_abort")
      if (input.toastManager && input.taskId) input.toastManager.removeTask(input.taskId)
      return `Task aborted.\n\nSession ID: ${input.sessionID}`
    }

    await sleep(syncTiming.POLL_INTERVAL_MS)
    pollCount++

    let sessionStatus:
      | ({ type: string; updatedAt?: string | number; revision?: string | number; messageCount?: number } & Record<
          string,
          unknown
        >)
      | undefined
    let statusFetched = false
    try {
      const statusResult = await client.session.status()
      const allStatuses = normalizeSDKResponse(statusResult, {} as Record<string, { type: string }>)
      sessionStatus = allStatuses[input.sessionID] as typeof sessionStatus
      statusFetched = true
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      log("[task] Poll status fetch failed, checking messages", { sessionID: input.sessionID, error: errorMessage })
    }

    if (pollCount % 10 === 0) {
      log("[task] Poll status", {
        sessionID: input.sessionID,
        pollCount,
        elapsed: Math.floor((now() - pollStart) / 1000) + "s",
        inactiveElapsed: Math.floor(inactiveElapsedMs / 1000) + "s",
        sessionStatus: sessionStatus?.type ?? "not_in_status",
      })
    }

    // Idle sessions are also absent from the status map, so absence alone is not terminal;
    // a session that the server repeatedly reports as not found is gone and can never finish.
    if (statusFetched && sessionStatus === undefined) {
      consecutiveDeletedChecks = (await isSyncSessionDeleted(client, input.sessionID))
        ? consecutiveDeletedChecks + 1
        : 0
      if (consecutiveDeletedChecks >= MIN_SESSION_GONE_POLLS) {
        log("[task] Poll stopped - session no longer exists", { sessionID: input.sessionID, pollCount })
        if (input.toastManager && input.taskId) input.toastManager.removeTask(input.taskId)
        return formatDeletedSyncSessionError(input.sessionID)
      }
    } else {
      consecutiveDeletedChecks = 0
    }

    const isActive = isActiveSessionStatus(sessionStatus)
    const statusRevision =
      sessionStatus &&
      (sessionStatus.updatedAt ?? sessionStatus.revision ?? sessionStatus.messageCount ?? sessionStatus.type)
    const statusChanged = statusRevision !== undefined && String(statusRevision) !== lastStatusRevision
    if (statusChanged) inactiveStart = now()

    // An active status (busy/retry/running) is not progress by itself: a child that hit a
    // terminal provider error can sit in "busy" forever with an unchanged message set.
    // Keep inspecting messages on the same staleness cadence so the error surfaces and the
    // inactivity timer only resets on observable change.
    nonActivePollsSinceMessageFetch++
    if (
      hasFetchedNonActiveMessages &&
      !statusChanged &&
      nonActivePollsSinceMessageFetch < MAX_NON_ACTIVE_STATUS_STALENESS_POLLS
    ) {
      continue
    }
    lastStatusRevision = statusRevision === undefined ? lastStatusRevision : String(statusRevision)
    nonActivePollsSinceMessageFetch = 0
    hasFetchedNonActiveMessages = true

    let messages: SessionMessage[]
    try {
      messages = await fetchSessionMessages(client, input.sessionID)
    } catch (error) {
      const errorMessage = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      log("[task] Poll messages fetch failed, retrying", { sessionID: input.sessionID, error: errorMessage })
      continue
    }

    if (!hasMessagesAfterAnchor(messages, input.anchorMessageID, input.anchorMessageCount)) continue

    const currentAssistantId = [...messages].reverse().find((m) => m.info?.role === "assistant")?.info?.id
    const messageStateChanged =
      lastObservedMessageCount !== undefined &&
      (messages.length !== lastObservedMessageCount || currentAssistantId !== lastObservedAssistantId)
    lastObservedMessageCount = messages.length
    lastObservedAssistantId = currentAssistantId
    if (messageStateChanged) inactiveStart = now()

    const sessionError = getTerminalSessionError(messages)
    if (sessionError) {
      log("[task] Poll detected terminal session error", { sessionID: input.sessionID, sessionError })
      return sessionError
    }

    // Completion is only judged once the session has left its active status; a busy child
    // whose last assistant turn merely looks finished is still working.
    if (!isActive && isSessionComplete(messages)) {
      if (isAwaitingChildContinuation(currentAssistantId)) {
        continue
      }
      log("[task] Poll complete - terminal finish detected", { sessionID: input.sessionID, pollCount })
      break
    }

    // Count new assistant turns to circuit-break infinite loops. This runs while the status
    // is still active too: a child looping through tool calls never leaves "busy", and every
    // new turn resets the inactivity timer above, so the turn budget is its only bound.
    const lastAssistant = [...messages].reverse().find((m) => m.info?.role === "assistant")
    if (lastAssistant?.info?.id && lastAssistant.info.id !== lastSeenAssistantId) {
      lastSeenAssistantId = lastAssistant.info.id
      assistantTurnCount++
      if (maxTurns > 0 && assistantTurnCount >= maxTurns) {
        log("[task] Max assistant turns reached, aborting to prevent infinite loop", {
          sessionID: input.sessionID,
          assistantTurnCount,
          maxTurns,
        })
        abortSyncSession(client, input.sessionID, "max_turns_exceeded")
        if (input.toastManager && input.taskId) input.toastManager.removeTask(input.taskId)
        const abortLine = `Task aborted: subagent exceeded ${maxTurns} assistant turns without completing. This usually indicates an infinite tool-call loop. Session ID: ${input.sessionID}`
        const latestText = latestAssistantText(messages)
        return latestText ? `${abortLine}\n\nLatest assistant text before the abort:\n${latestText}` : abortLine
      }
    }

    if (isActive) continue

    const hasAssistantText = messages.some((m) => {
      if (m.info?.role !== "assistant") return false
      const parts = m.parts ?? []
      return parts.some((p) => {
        if (p.type !== "text" && p.type !== "reasoning") return false
        const text = (p.text ?? "").trim()
        return text.length > 0
      })
    })

    if (!lastAssistant?.info?.finish && hasAssistantText) {
      if (isAwaitingChildContinuation(lastAssistant?.info?.id)) {
        continue
      }
      log("[task] Poll complete - assistant text detected (fallback)", {
        sessionID: input.sessionID,
        pollCount,
      })
      break
    }
  }

  if (timedOut) {
    log("[task] Poll inactivity timeout reached", { sessionID: input.sessionID, pollCount })
    abortSyncSession(client, input.sessionID, "poll_timeout")
  }

  return timedOut
    ? `Poll inactivity timeout reached after ${maxPollTimeMs}ms without active OpenCode status for session ${input.sessionID}`
    : null
}
