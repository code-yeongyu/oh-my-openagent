import { log } from "@oh-my-opencode/utils"

import type { TaskRecord, TaskStatus } from "../state"
import { buildCompletionDetails, buildCompletionMessage } from "./notification"
import { routeCompletion, shouldNotifyRecord } from "./routing"
import type {
  CompletionDetails,
  CompletionNotifier,
  CompletionNotifierDeps,
  CompletionNotifierStore,
  CompletionRequest,
  DeliveredDecision,
  FlushInput,
  FlushResult,
  NotifyResult,
  ParentNotifier,
  ParentNotifierMessage,
  ParentState,
  ReconcileUnnotifiedNotificationsInput,
  RecordDeliveryFailureInput,
  RoutingDecision,
} from "./types"

const TERMINAL_STATUSES = new Set<TaskStatus>(["completed", "error", "cancelled", "interrupted", "lost"])
const MAX_SCHEDULED_RETRIES = 8
const RETRY_BASE_MS = 500
const RETRY_MAX_MS = 30_000
const RETRY_JITTER_MS = 200

type BufferedEntry = {
  readonly task_id: string
  readonly epoch: number
  readonly details: CompletionDetails
}

export function createCompletionNotifier(deps: CompletionNotifierDeps): CompletionNotifier {
  const buffered = new Map<string, BufferedEntry[]>()
  const scheduledRetries = new Map<string, () => void>()
  const scheduledRetryCounts = new Map<string, number>()
  const schedule = deps.schedule ?? defaultSchedule
  const getParentState = deps.getParentState ?? (() => ({ kind: "idle" }))
  const getCurrentSessionId = deps.getCurrentSessionId ?? (() => undefined)

  function finishRetryChain(entry: BufferedEntry): void {
    const key = retryKey(entry)
    const cancel = scheduledRetries.get(key)
    scheduledRetries.delete(key)
    scheduledRetryCounts.delete(key)
    cancel?.()
  }

  function scheduleRetry(entry: BufferedEntry): void {
    const key = retryKey(entry)
    if (scheduledRetries.has(key)) return
    const retryNumber = (scheduledRetryCounts.get(key) ?? 0) + 1
    if (retryNumber > MAX_SCHEDULED_RETRIES) {
      // Exhausted the backoff ladder: drop the retry state so it does not leak for the lifetime of
      // the process. A later reconcile or notifyTerminal for the same epoch will restart fresh.
      finishRetryChain(entry)
      return
    }
    scheduledRetryCounts.set(key, retryNumber)
    const cancel = schedule(() => {
      scheduledRetries.delete(key)
      runScheduledRetry(entry)
    }, retryDelay(retryNumber))
    scheduledRetries.set(key, cancel)
  }

  function runScheduledRetry(entry: BufferedEntry): void {
    const fresh = deps.store.load(entry.task_id)
    if (fresh === null) return finishRetryChain(entry)
    if (fresh.notification.run_epoch !== entry.epoch) return finishRetryChain(entry)
    if (!TERMINAL_STATUSES.has(fresh.status)) return finishRetryChain(entry)
    if (!shouldNotifyRecord(fresh)) return finishRetryChain(entry)
    if (fresh.notification.notified_epoch >= entry.epoch) return finishRetryChain(entry)

    const decision = routeCompletion(getParentState())
    if (fresh.parent_session_id !== getCurrentSessionId()) return finishRetryChain(entry)
    if (decision.kind === "buffer") {
      pushBuffered(buffered, fresh.parent_session_id, entry)
      finishRetryChain(entry)
      return
    }

    const delivered = deliverWithRetry(deps.notifier, buildDeliveryMessage([entry.details], decision))
    if (delivered.ok) {
      // Only QUEUED: the count stays, because the failure of this very attempt may still come back through
      // recordDeliveryFailure. Starting over at one there is what sent the same notice about every second (#17834).
      persistNotified(deps.store, fresh.task_id, entry.epoch)
      return
    }
    scheduleRetry(entry)
  }

  function deliverRecord(record: TaskRecord, details: CompletionDetails, parentState: ParentState): NotifyResult {
    const entry = { task_id: record.task_id, epoch: record.notification.run_epoch, details }
    const decision = routeCompletion(parentState)
    if (decision.kind === "buffer") {
      pushBuffered(buffered, record.parent_session_id, entry)
      return { kind: "buffered", reason: decision.reason }
    }

    const delivered = deliverWithRetry(deps.notifier, buildDeliveryMessage([details], decision))
    if (delivered.ok) {
      finishRetryChain(entry)
      persistNotified(deps.store, record.task_id, entry.epoch)
      return { kind: "delivered", decision: deliveredDecision(decision) }
    }
    recordFailure(deps.store, record.task_id, entry.epoch, delivered.error)
    scheduleRetry(entry)
    return { kind: "failed" }
  }

  function notifyTerminal(request: CompletionRequest): NotifyResult {
    if (!request.runInBackground) return { kind: "skipped", reason: "sync-task" }
    const record = deps.store.load(request.record.task_id) ?? request.record
    if (!TERMINAL_STATUSES.has(record.status)) return { kind: "skipped", reason: "not-terminal" }
    if (!shouldNotifyRecord(record)) return { kind: "skipped", reason: "non-notifying-terminal" }

    if (record.notification.notified_epoch >= record.notification.run_epoch) {
      return { kind: "skipped", reason: "already-notified" }
    }

    const details = buildDetails(record, request.tokens)
    return deliverRecord(record, details, request.parentState)
  }

  // The omo-senpi adapter enqueues into a shared idle-injection coordinator, so a returning enqueue
  // only means QUEUED: the batched flush can still fail, and a /reload retires the coordinator and
  // hands the whole window back as delivery failures. persistNotified already ran for those records,
  // and reconcileUnnotifiedNotifications skips anything with notified_epoch >= run_epoch - so unless
  // the epoch is rolled back here, a child that finished inside the batch window before a reload is
  // recorded as notified and NO path ever redelivers it. Roll back, stamp the failure (the audit
  // trail), and re-enter the normal retry ladder.
  function recordDeliveryFailure(input: RecordDeliveryFailureInput): void {
    for (const taskId of input.taskIds) {
      const fresh = deps.store.load(taskId)
      if (fresh === null) continue
      if (!TERMINAL_STATUSES.has(fresh.status)) continue
      if (!shouldNotifyRecord(fresh)) continue
      const epoch = fresh.notification.run_epoch
      unpersistNotified(deps.store, taskId, epoch)
      recordFailure(deps.store, taskId, epoch, input.error)
      scheduleRetry({ task_id: taskId, epoch, details: buildDetails(fresh) })
    }
  }

  function flushBuffered(input: FlushInput): FlushResult {
    const entries = buffered.get(input.sessionId)
    if (entries === undefined || entries.length === 0) return { kind: "empty" }
    buffered.delete(input.sessionId)

    if (input.replaced) {
      for (const entry of entries) dropEntry(deps.store, entry)
      return { kind: "dropped", count: entries.length }
    }

    const message: ParentNotifierMessage = {
      ...buildCompletionMessage(entries.map((entry) => entry.details)),
      triggerTurn: true,
    }
    const delivered = deliverWithRetry(deps.notifier, message)
    if (!delivered.ok) {
      for (const entry of entries) recordEntryFailure(deps.store, entry, delivered.error)
      return { kind: "failed", count: entries.length }
    }
    for (const entry of entries) persistEntry(deps.store, entry)
    return { kind: "flushed", count: entries.length }
  }

  function bufferedCount(sessionId: string): number {
    return buffered.get(sessionId)?.length ?? 0
  }

  // Crash recovery: the in-memory buffer dies with the process, so on session start every
  // terminal child of THIS session that still owes a notification goes through the normal
  // delivery path (dedupe identity stays (task_id, run_epoch)). Two populations owe one:
  // (a) notify_on_terminal records whose latest run_epoch was never recorded notified, and
  // (b) legacy pre-upgrade records with an in-flight failed delivery (notification_failed_epoch
  // set) so their retries survive the upgrade.
  function reconcileUnnotifiedNotifications(input: ReconcileUnnotifiedNotificationsInput): void {
    const listed = deps.store.list()
    for (const record of listed.records) {
      const epoch = record.notification.run_epoch
      if (record.parent_session_id !== input.sessionId) continue
      if (record.notification.notified_epoch >= epoch) continue
      if (!TERMINAL_STATUSES.has(record.status)) continue
      if (!shouldNotifyRecord(record)) continue
      if (!owesNotification(record)) continue
      // A LIVE in-memory buffered entry already owns delivery of this (task_id, run_epoch) - the
      // next flush delivers it. Reconcile only recovers notifications whose buffer died with the
      // process; delivering here too would double-notify (chaos inv1).
      if (hasBuffered(buffered, record.parent_session_id, record.task_id, epoch)) continue
      deliverRecord(record, buildDetails(record), input.parentState)
    }
  }

  function owesNotification(record: TaskRecord): boolean {
    return record.notify_on_terminal || record.notification.notification_failed_epoch !== undefined
  }

  function buildDetails(record: TaskRecord, tokens?: number): CompletionDetails {
    return buildCompletionDetails(record, {
      ...(tokens === undefined ? {} : { tokens }),
      ...(deps.stateDir === undefined ? {} : { stateDir: deps.stateDir }),
    })
  }

  return {
    notifyTerminal,
    recordDeliveryFailure,
    flushBuffered,
    reconcileUnnotifiedNotifications,
    reconcileFailedNotifications: reconcileUnnotifiedNotifications,
    bufferedCount,
  }
}

// Every delivered notification stamps triggerTurn:true; the omo-senpi adapter routes it through the
// idle-injection coordinator, which batches ALL ready notifications into ONE injection steered into
// the running turn at the next tool-call boundary (unconditional-steer contract).
function buildDeliveryMessage(
  details: readonly CompletionDetails[],
  decision: Exclude<RoutingDecision, { kind: "buffer" }>,
): ParentNotifierMessage {
  void decision
  const base = buildCompletionMessage(details)
  return { ...base, triggerTurn: true }
}

function deliveredDecision(decision: Exclude<RoutingDecision, { kind: "buffer" }>): DeliveredDecision {
  return decision.kind === "wake" ? "wake" : "deliver_streaming"
}

function defaultSchedule(fn: () => void, delayMs: number): () => void {
  const timer = setTimeout(fn, delayMs)
  timer.unref?.()
  return () => clearTimeout(timer)
}

export function retryDelay(retryNumber: number): number {
  const exponent = Math.min(retryNumber - 1, 8)
  const backoffMs = RETRY_BASE_MS * 2 ** exponent
  const jitterMs = Math.floor(Math.random() * RETRY_JITTER_MS)
  return Math.min(RETRY_MAX_MS, backoffMs + jitterMs)
}

function retryKey(entry: BufferedEntry): string {
  return `${entry.task_id}:${entry.epoch}`
}

function hasBuffered(
  buffered: Map<string, BufferedEntry[]>,
  sessionId: string,
  taskId: string,
  epoch: number,
): boolean {
  return (buffered.get(sessionId) ?? []).some((entry) => entry.task_id === taskId && entry.epoch === epoch)
}

function deliverWithRetry(
  notifier: ParentNotifier,
  message: ParentNotifierMessage,
): { readonly ok: true } | { readonly ok: false; readonly error: unknown } {
  const first = tryEnqueue(notifier, message)
  if (first.ok) return first
  return tryEnqueue(notifier, message)
}

function tryEnqueue(
  notifier: ParentNotifier,
  message: ParentNotifierMessage,
): { readonly ok: true } | { readonly ok: false; readonly error: unknown } {
  try {
    notifier.enqueue(message)
    return { ok: true }
  } catch (error) {
    return { ok: false, error }
  }
}

// W1-V F5: defense-in-depth dedupe. The notified_epoch guard only rejects ALREADY-PERSISTED
// notifications; a buffered entry is not persisted until flush, so two notifyTerminal calls for the
// same terminal (task_id, epoch) before a flush would otherwise buffer - and later deliver - twice.
function pushBuffered(buffered: Map<string, BufferedEntry[]>, sessionId: string, entry: BufferedEntry): void {
  const existing = buffered.get(sessionId) ?? []
  if (existing.some((buffered) => buffered.task_id === entry.task_id && buffered.epoch === entry.epoch)) return
  existing.push(entry)
  buffered.set(sessionId, existing)
}

// Epoch-only bookkeeping: a conditional mutate re-reads fresh inside the record lock and patches
// ONLY the notification epochs, leaving every other field untouched, so a concurrent
// residency/host_pid claim written by reconcile is never clobbered by a stale whole-record replace.
function persistNotified(store: CompletionNotifierStore, taskId: string, epoch: number): void {
  store.mutate(taskId, (fresh) =>
    fresh.notification.notified_epoch >= epoch
      ? fresh
      : { ...fresh, notification: { ...fresh.notification, notified_epoch: epoch } },
  )
}

// Undo an optimistic persistNotified for an epoch that turned out undelivered. Lowering it to
// epoch - 1 (never raising it) is what makes reconcileUnnotifiedNotifications see the record as still
// owing a notification; -1 is the never-notified sentinel, so epoch 0 rolls back to it exactly.
function unpersistNotified(store: CompletionNotifierStore, taskId: string, epoch: number): void {
  store.mutate(taskId, (fresh) =>
    fresh.notification.notified_epoch < epoch
      ? fresh
      : { ...fresh, notification: { ...fresh.notification, notified_epoch: epoch - 1 } },
  )
}

function recordFailure(store: CompletionNotifierStore, taskId: string, epoch: number, error: unknown): void {
  store.appendEvent(taskId, { type: "notification_failed", payload: { epoch, error: String(error) } })
  store.mutate(taskId, (fresh) =>
    fresh.notification.notified_epoch >= epoch || fresh.notification.notification_failed_epoch === epoch
      ? fresh
      : { ...fresh, notification: { ...fresh.notification, notification_failed_epoch: epoch } },
  )
  log("senpi-task completion delivery failed", { taskId, epoch })
}

function persistEntry(store: CompletionNotifierStore, entry: BufferedEntry): void {
  persistNotified(store, entry.task_id, entry.epoch)
}

function recordEntryFailure(store: CompletionNotifierStore, entry: BufferedEntry, error: unknown): void {
  if (store.load(entry.task_id) !== null) recordFailure(store, entry.task_id, entry.epoch, error)
}

function dropEntry(store: CompletionNotifierStore, entry: BufferedEntry): void {
  store.appendEvent(entry.task_id, { type: "notification_dropped", payload: { epoch: entry.epoch } })
  log("senpi-task completion dropped for replaced session", { taskId: entry.task_id, epoch: entry.epoch })
}
