import { readFile } from "node:fs/promises"
import { join } from "node:path"

import {
  maxSendMs,
  postWithRetry,
  type AttemptGate,
  type IngestKeySource,
  type OtlpFetch,
  type PostOutcome,
} from "./otlp-http"
import { createSpoolNotBefore } from "./otlp-spool-not-before"
import {
  claimBatch,
  deleteFile,
  dropFile,
  oldestSealedBatches,
  quarantineFile,
  releaseClaim,
  renewClaim,
  type SpoolContext,
} from "./otlp-spool-dir"
import { spoolRequest } from "./otlp-spool-file"
import type { TelemetryDiagnosticEvent } from "./types"

export type BatchSenderInput = {
  readonly ctx: SpoolContext
  readonly endpoint: string
  readonly ingestKey: IngestKeySource
  readonly fetch: OtlpFetch
  readonly requestTimeoutMs: number
  readonly leaseRenewIntervalMs: number
  readonly sleep: (ms: number, abort: AbortSignal) => Promise<void>
  readonly random: () => number
  readonly consent: () => boolean
  readonly onAccepted: () => void
  readonly report: (event: TelemetryDiagnosticEvent, error?: unknown) => void
}

/**
 * Sends sealed batches oldest first, one file per request, each under a renamed claim with a lease.
 * A file whose send must be retried later ends the pass and pauses the timers' passes, so an outage never spins.
 * A pass ends at the first `key_pending`: without a key no other file can be sent either.
 */
export type SendResult = PostOutcome["kind"] | "unauthorized" | "missing" | "failed"

/** How long the timers send nothing after a batch used up its attempts; each further failure doubles it, up to the cap. */
const OUTAGE_PAUSE_MS = 60_000
const MAX_OUTAGE_PAUSE_MS = 15 * 60_000

export class BatchSender {
  readonly #input: BatchSenderInput
  readonly #abort = new AbortController()
  readonly #deferred = new Set<string>()
  /** Batches an acknowledged send owns; the pump never claims them while that send runs. */
  readonly #reserved = new Set<string>()
  #pumping: Promise<void> | null = null
  #rerun = false
  #inFlight: string | undefined
  #claiming: Promise<unknown> | undefined
  #stopped = false
  /** Batches in a row that used up their attempts; any settled answer from the collector ends the run. */
  #outages = 0
  #pausedUntil = 0

  constructor(input: BatchSenderInput) {
    this.#input = input
  }

  /** A flush the caller asked for: every batch may be tried again now, an outage pause included. */
  newCycle(): void {
    this.#deferred.clear()
    this.#pausedUntil = 0
  }

  /**
   * The flush timer's cycle. During an outage the batches not tried yet go first, so one the collector
   * always fails cannot hold back the ones behind it.
   */
  nextCycle(): void {
    if (this.#isPaused()) return
    if (this.#outages === 0 || this.#pending().length === 0) this.#deferred.clear()
  }

  // A pause longer than the cap means the clock was set back; it must not hold the spool for that long.
  #isPaused(): boolean {
    const left = this.#pausedUntil - this.#input.ctx.nowMs()
    return left > 0 && left <= MAX_OUTAGE_PAUSE_MS
  }

  #pending(): ReturnType<typeof oldestSealedBatches> {
    try {
      return oldestSealedBatches(this.#input.ctx.dir).filter(
        (entry) => !this.#deferred.has(entry.batchId) && !this.#reserved.has(entry.batchId),
      )
    } catch (error) {
      this.#input.report("telemetry_spool_sweep_failed", error)
      return []
    }
  }

  reserve(batchId: string): void {
    this.#reserved.add(batchId)
  }

  /**
   * Sends one reserved batch now and answers how it ended. Whatever the outcome, the reservation ends, so a
   * batch that was not accepted stays spooled and the pump delivers it later like any other.
   */
  async sendNow(batchId: string): Promise<SendResult> {
    try {
      if (this.#stopped || !this.#input.consent()) return "missing"
      const entry = oldestSealedBatches(this.#input.ctx.dir).find((batch) => batch.batchId === batchId)
      if (entry === undefined) return "missing"
      const claimed = await claimBatch(this.#input.ctx, entry)
      if (claimed === null) return "missing"
      return await this.#send(claimed)
    } catch (error) {
      this.#input.report("telemetry_otlp_send_failed", error)
      return "failed"
    } finally {
      this.#reserved.delete(batchId)
    }
  }

  pump(): Promise<void> {
    if (this.#pumping !== null) {
      this.#rerun = true
      return this.#pumping
    }
    this.#pumping = (async () => {
      do {
        this.#rerun = false
        await this.#pass()
      } while (this.#rerun && !this.#stopped)
    })().finally(() => {
      this.#pumping = null
    })
    return this.#pumping
  }

  /**
   * Releases the in-flight claim, and waits (no longer than `grace`) for a claim rename still in
   * progress so the pass can release that one too instead of leaving it claimed until its lease ends.
   */
  async stop(grace: Promise<void>): Promise<void> {
    this.#stopped = true
    this.#abort.abort()
    const inFlight = this.#inFlight
    if (inFlight !== undefined) this.#release(inFlight)
    const claiming = this.#claiming
    if (claiming !== undefined)
      await Promise.race([
        claiming.then(
          () => undefined,
          () => undefined,
        ),
        grace,
      ])
  }

  #release(claimed: string): void {
    try {
      releaseClaim(this.#input.ctx, claimed)
    } catch (error) {
      this.#input.report("telemetry_otlp_send_failed", error)
    }
  }

  async #pass(): Promise<void> {
    const ctx = this.#input.ctx
    // One directory listing serves a whole run of sends; the spool is re-listed only once that run
    // is used up, so a pass over n files costs O(n) directory reads instead of one per file.
    let pending: ReturnType<typeof oldestSealedBatches> = []
    while (!this.#stopped && this.#input.consent() && !this.#isPaused()) {
      if (pending.length === 0) pending = this.#pending()
      const next = pending.shift()
      if (next === undefined) return
      this.#deferred.add(next.batchId)
      // A claim that completes after stop() is released before the promise stop() waits on settles.
      const claiming = claimBatch(ctx, next).then((claimed) => {
        if (claimed === null || !this.#stopped) return claimed
        this.#release(claimed)
        return null
      })
      this.#claiming = claiming
      let claimed: string | null
      try {
        claimed = await claiming
      } catch (error) {
        // The batch keeps its name (or its lease runs out) and a later pass retries it; the pump never rejects.
        this.#input.report("telemetry_otlp_send_failed", error)
        claimed = null
      } finally {
        this.#claiming = undefined
      }
      if (claimed !== null && (await this.#send(claimed)) === "key_pending") return
    }
  }

  /**
   * Re-asserts the claim by renaming it to a fresh lease right before each attempt. Rename is the
   * mutual exclusion: if the lease expired while this process was stalled and another process took
   * the batch, the rename fails and this process never sends it. Withdrawn consent deletes it unsent.
   */
  #gate(): AttemptGate {
    if (!this.#input.consent()) return "withdrawn"
    const current = this.#inFlight
    const renewed = current === undefined ? null : renewClaim(this.#input.ctx, current)
    if (renewed === null) return "lost"
    this.#inFlight = renewed
    return "send"
  }

  async #send(claimed: string): Promise<SendResult> {
    const ctx = this.#input.ctx
    this.#inFlight = claimed
    // Past the longest possible send, the lease is left to expire so another process can take over.
    const deadlineMs = ctx.nowMs() + maxSendMs(this.#input.requestTimeoutMs)
    const renew = setInterval(() => {
      if (ctx.nowMs() > deadlineMs) return
      const current = this.#inFlight
      // A timer has no caller to reject to: an error here would be an uncaught exception in the host.
      try {
        const renewed = current === undefined ? null : renewClaim(ctx, current)
        if (renewed !== null) this.#inFlight = renewed
      } catch (error) {
        this.#input.report("telemetry_spool_write_failed", error)
      }
    }, this.#input.leaseRenewIntervalMs)
    renew.unref?.()
    try {
      const request = spoolRequest(new Uint8Array(await readFile(join(ctx.dir, claimed))))
      if (request.kind === "corrupt") {
        quarantineFile(ctx, claimed)
        return "rejected"
      }
      const outcome = await postWithRetry(
        {
          fetch: this.#input.fetch,
          sleep: this.#input.sleep,
          random: this.#input.random,
          endpoint: this.#input.endpoint,
          ingestKey: this.#input.ingestKey,
          abort: this.#abort.signal,
          requestTimeoutMs: this.#input.requestTimeoutMs,
          beforeAttempt: () => this.#gate(),
          notBefore: createSpoolNotBefore(ctx.dir),
        },
        request.signal,
        request.body,
      )
      if (outcome.kind === "retry_later") {
        this.#pausedUntil = ctx.nowMs() + Math.min(OUTAGE_PAUSE_MS * 2 ** this.#outages, MAX_OUTAGE_PAUSE_MS)
        this.#outages += 1
      } else if (outcome.kind === "accepted" || outcome.kind === "rejected") {
        this.#outages = 0
        this.#pausedUntil = 0
      }
      const current = this.#inFlight ?? claimed
      if (outcome.kind === "accepted") {
        deleteFile(ctx.dir, current)
        this.#input.onAccepted()
        if (outcome.partial !== undefined && outcome.partial.rejected > 0) {
          this.#input.report("telemetry_otlp_partial_success", new Error(outcome.partial.message))
        }
      } else if (outcome.kind === "rejected") {
        dropFile(ctx, current, "rejected")
      } else if (outcome.kind === "withdrawn") {
        deleteFile(ctx.dir, current)
      } else if (outcome.kind !== "lost" && !this.#stopped) {
        releaseClaim(ctx, current)
        if (outcome.kind === "retry_later") this.#input.report("telemetry_otlp_send_failed")
      }
      return outcome.kind === "rejected" && outcome.status === 401 ? "unauthorized" : outcome.kind
    } catch (error) {
      // After stop() the claim has already been released, so a read that lost the file is expected.
      if (this.#stopped) return "aborted"
      this.#input.report("telemetry_otlp_send_failed", error)
      this.#release(this.#inFlight ?? claimed)
      return "failed"
    } finally {
      clearInterval(renew)
      this.#inFlight = undefined
    }
  }
}
