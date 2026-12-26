import { randomUUID } from "node:crypto"

import { retryDelay } from "@oh-my-opencode/senpi-task"

import type { RefusedBatchKeeper, WakeTicket } from "./idle-injection-coordinator"
import { failItems, settleItemReceipts } from "./idle-injection-items"
import type { SenpiExtensionAPI } from "./types"

/** How often a refused batch is sent again. The engine keeps one it could not start a turn for, so this ends soon. */
const MAX_BATCH_RETRIES = 8

type Take = Parameters<RefusedBatchKeeper["take"]>
type RefusedBatch = Take[0] & {
  readonly report: Take[2]
  attempts: number
  /** A re-send is out: the engine holds the batch and has not answered yet. */
  sending: boolean
  error: unknown
  cancelRetry: () => void
}

/** Under one ticket a re-send joins what the engine still holds instead of adding a copy. Older engines have none. */
export function openWakeTicket(pi: Pick<SenpiExtensionAPI, "lifecycle">): WakeTicket | undefined {
  try {
    const custody = pi.lifecycle?.obligations?.open(`omo:wake:${randomUUID()}`, "background")
    if (custody === undefined) return undefined
    return { id: custody.ticket(), abandon: () => custody.close("cancelled") }
  } catch {
    // Not bound to a session, or no longer: the send that follows meets the same engine and reports it to the producers.
    return undefined
  }
}

/** What senpi's DeliveryTicketRefused says about the batch; any other error may pass. */
function readRefusal(error: unknown): "delivered" | "retry" | "failed" {
  if (!(error instanceof Error) || error.name !== "DeliveryTicketRefused") return "retry"
  const reason = "reason" in error ? error.reason : undefined
  if (reason === "consumed" || reason === "closed") return "delivered"
  return reason === "delivering" ? "retry" : "failed"
}

const engineKeeps = (error: unknown): boolean => error instanceof Error && error.name === "AccountUsageLimitError"

const isCleared = (error: unknown): boolean => error instanceof Error && error.name === "QueuedDeliveryCleared"

/**
 * Sends a batch the engine refused again, as a whole and under its own ticket, before its producers hear anything: other
 * items under that ticket would be refused, and another ticket would be one more copy. That is what filled conversations
 * at a usage limit (#17834).
 *
 * The engine queues a batch whose turn it refused and delivers it itself, with the next turn or when the session is opened
 * again. So a batch counts as delivered when the session ends at a usage limit, or while a re-send has no answer yet
 * (#17884). Any other refusal counts as lost: a notice that comes twice is better than one that never comes.
 * One loss is left: a batch counted as delivered at the end of a session is gone if the queue is cleared after reopening it.
 */
export function createRefusedBatches(
  pi: Pick<SenpiExtensionAPI, "lifecycle">,
  scheduleRetry: (retry: () => void, delayMs: number) => () => void = (retry, delayMs) => {
    const timer = setTimeout(retry, delayMs)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
): RefusedBatchKeeper {
  const waiting = new Set<RefusedBatch>()
  let retired = false

  function deliver(refused: RefusedBatch, result: unknown): void {
    waiting.delete(refused)
    refused.report(settleItemReceipts(refused.injections, result))
  }

  function giveUp(refused: RefusedBatch): void {
    refused.cancelRetry()
    if (refused.sending || engineKeeps(refused.error)) return deliver(refused, undefined)
    waiting.delete(refused)
    try {
      refused.ticket.abandon()
    } catch {
      // The session is gone, and with it what it owed.
    }
    refused.report(failItems(refused.injections, refused.error))
  }

  function refuse(refused: RefusedBatch, error: unknown): void {
    // The engine may have queued it, whatever the error: only a send that waits on the queued message hears that it was
    // cleared, and tells us at the session's end that the engine still holds it.
    const queuedNow = !isCleared(error) && (refused.attempts === 0 || isCleared(refused.error))
    refused.error = error
    const meaning = readRefusal(error)
    if (meaning === "delivered") return deliver(refused, undefined)
    if (meaning === "failed" || retired || refused.attempts >= MAX_BATCH_RETRIES) return giveUp(refused)
    refused.attempts += 1
    waiting.add(refused)
    if (queuedNow) return sendAgain(refused)
    refused.cancelRetry = scheduleRetry(() => sendAgain(refused), retryDelay(refused.attempts))
  }

  // A re-send that joins a message the engine still holds answers when that message is written, which may be much later.
  function sendAgain(refused: RefusedBatch): void {
    refused.sending = true
    void Promise.resolve()
      .then(refused.send)
      .then(
        (result) => {
          if (waiting.has(refused)) deliver(refused, result)
        },
        (error: unknown) => {
          refused.sending = false
          if (waiting.has(refused)) refuse(refused, error)
          // After a reload the engine still holds what this runtime handed over; cleared there, it is owed again.
          else if (retired && isCleared(error)) refused.report(failItems(refused.injections, error))
        },
      )
  }

  return {
    openTicket: () => openWakeTicket(pi),
    take: (batch, error, report) =>
      refuse({ ...batch, report, attempts: 0, sending: false, error, cancelRetry: () => undefined }, error),
    async retire() {
      retired = true
      if (waiting.size === 0) return
      // The engine clears the queue just before it ends the session; that answer is still on its way.
      await new Promise((resolve) => setImmediate(resolve))
      for (const refused of [...waiting]) giveUp(refused)
    },
  }
}
