import { context } from "@opentelemetry/api"

import { createTelemetryProviders, type TelemetryProviders } from "./otel-providers"
import { createTraceparentFetch, OMO_TRACE_HOSTS, urlHost } from "./otel-traceparent-fetch"
import { createTurnTracing } from "./otel-turn-span"
import { captureAcknowledged } from "./otlp-acknowledged-capture"
import { BatchSender } from "./otlp-batch-sender"
import { DEFAULT_REQUEST_TIMEOUT_MS } from "./otlp-http"
import { resolveOtlpEndpoint, type WireAttributes } from "./otlp-config"
import { safeConsent } from "./otlp-gate"
import { createBatchId, SPOOL_CAP_BYTES, SPOOL_MAX_AGE_MS, sweepSpool, type SpoolContext } from "./otlp-spool-dir"
import { DropCounter } from "./otlp-drop-counter"
import { SpoolCap } from "./otlp-spool-cap"
import { purgeReport, purgeSpool } from "./otlp-spool-purge"
import { isPidAlive } from "./otlp-pid-alive"
import { abortableSleep, delay, everyUnref } from "./otlp-sleep"
import type { CreateOtlpTelemetryTransportInput, OtlpTelemetryTransport } from "./otlp-transport-types"
import type { SpoolWriter } from "./otlp-wal"
import type { TelemetryCaptureMessage, TelemetryDiagnosticEvent } from "./types"

const SEAL_BYTES = 200 * 1024
const LEASE_RENEW_INTERVAL_MS = 60_000
const SHUTDOWN_CLEANUP_RESERVE_MS = 200

/**
 * The sender itself, with no opt-out check of its own. Only `startOtlpTransport` (otlp-sender.ts), which
 * checks every opt-out and consent first, loads this module; tests drive it directly.
 */
export function createOtlpSender(input: CreateOtlpTelemetryTransportInput): OtlpTelemetryTransport {
  return new OtlpSender(input, resolveOtlpEndpoint(input.env ?? process.env, input.endpoint)).transport
}

class OtlpSender {
  readonly transport: OtlpTelemetryTransport
  readonly #input: CreateOtlpTelemetryTransportInput
  readonly #ctx: SpoolContext
  readonly #providers: TelemetryProviders
  readonly #consent: () => boolean
  readonly #batches: BatchSender
  readonly #cap: SpoolCap
  readonly #drops = new DropCounter()
  readonly #timers: { readonly cancel: () => void }[] = []
  readonly #started: Promise<void>
  #stopped = false

  constructor(input: CreateOtlpTelemetryTransportInput, endpoint: string) {
    this.#input = input
    this.#consent = safeConsent(input)
    this.#providers = createTelemetryProviders({
      resource: input.resource,
      scope: input.scope,
      spoolDir: input.spoolDir,
      spans: input.spans,
      ...(input.bootId === undefined ? {} : { bootId: input.bootId }),
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      ...(input.clock === undefined ? {} : { clock: input.clock }),
      consent: this.#consent,
      onAppended: (writer) => this.#onAppended(writer),
      onWriteError: (error, records) => this.#onWriteError(error, records),
    })
    this.#ctx = {
      dir: input.spoolDir,
      bootId: this.#providers.bootId,
      pid: input.pid ?? process.pid,
      nowMs: input.nowMs ?? Date.now,
      isPidAlive: input.isPidAlive ?? isPidAlive,
      capBytes: input.capBytes ?? SPOOL_CAP_BYTES,
      maxAgeMs: input.maxAgeMs ?? SPOOL_MAX_AGE_MS,
      onLockLeft: (error) => this.#report("telemetry_spool_write_failed", error),
      onDrop: (reason, records) => this.#drops.add(reason, records),
    }
    this.#cap = new SpoolCap(this.#ctx)
    this.#batches = new BatchSender({
      ctx: this.#ctx,
      endpoint,
      ingestKey: input.ingestKey,
      // The collector this transport was pointed at is ours by definition (OMO_TELEMETRY_ENDPOINT included).
      fetch: createTraceparentFetch(
        input.fetch ?? fetch,
        [...OMO_TRACE_HOSTS, urlHost(endpoint) ?? ""].filter((host) => host !== ""),
      ),
      requestTimeoutMs: input.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      leaseRenewIntervalMs: input.leaseRenewIntervalMs ?? LEASE_RENEW_INTERVAL_MS,
      sleep: input.sleep ?? abortableSleep,
      random: input.random ?? Math.random,
      consent: this.#consent,
      onAccepted: () => this.#drops.accepted(),
      report: (event, error) => this.#report(event, error),
    })
    // The startup sweep + pass runs first; a flush waits for it, so a batch sealed by an early flush is
    // never left behind by a pass that listed the spool before the seal.
    // Settled, never rejected: a failed startup pass is reported once, and later flushes still run.
    this.#started =
      input.autoStart === false
        ? Promise.resolve()
        : this.#start().catch((error: unknown) => this.#report("telemetry_otlp_send_failed", error))
    this.transport = {
      sampling: { rawTurnRate: 1 },
      tracer: this.#providers.tracer,
      traces: createTurnTracing({ tracer: this.#providers.tracer, isEnabled: () => !this.#stopped && this.#consent() }),
      endpoint,
      ready: this.#started,
      capture: (message) => this.#capture(message),
      captureImmediate: (message) =>
        captureAcknowledged(
          {
            stopped: () => this.#stopped,
            started: this.#started,
            spooledRecords: () => this.#providers.logWriter.records,
            capture: (value) => this.#capture(value),
            sealReserved: () => this.#seal(this.#providers.logWriter, (id) => this.#batches.reserve(id)),
            sendNow: (id) => this.#batches.sendNow(id),
          },
          message,
        ),
      flush: () => this.#flush(),
      shutdown: () => this.#shutdown(),
      sweep: () =>
        this.#guard("telemetry_spool_sweep_failed", () => {
          sweepSpool(this.#ctx)
          this.#cap.enforce()
        }),
      droppedEvents: () => this.#drops.sinceAccepted(),
    }
  }

  #start(): Promise<void> {
    const every = this.#input.scheduleEvery ?? everyUnref
    this.#timers.push(
      every(() => this.#flush(() => this.#batches.nextCycle()), this.#input.flushIntervalMs ?? 10_000),
      every(() => this.#sweepTick(), this.#input.sweepIntervalMs ?? 60_000),
    )
    return Promise.resolve().then(() => this.#sweepTick())
  }

  /** Start and every 60 s: recover what dead or stalled processes left, cap the spool, replay; purge if consent ended. */
  #sweepTick(): Promise<void> {
    if (this.#stopped) return Promise.resolve()
    if (!this.#consent()) {
      this.#purge()
      return Promise.resolve()
    }
    this.transport.sweep()
    return this.#batches.pump()
  }

  #report(event: TelemetryDiagnosticEvent, error?: unknown): void {
    this.#input.diagnostics?.({
      event,
      source: this.#input.source ?? "otlp",
      error,
      errorKind: error === undefined ? undefined : error instanceof Error ? "error" : "non_error",
    })
  }

  /** Records that never reached the spool, or were in an abandoned active file, are a counted loss like any other drop. */
  #onWriteError(error: unknown, records: number): void {
    this.#report("telemetry_spool_write_failed", error)
    this.#ctx.onDrop("write_failed", records)
  }

  #guard(event: TelemetryDiagnosticEvent, run: () => void): void {
    try {
      run()
    } catch (error) {
      this.#report(event, error)
    }
  }

  #emit(name: string, attributes: WireAttributes): void {
    const uid = attributes["log.record.uid"]
    this.#providers.logger.emit({
      eventName: `omo.${name}`,
      attributes: {
        ...attributes,
        "log.record.uid":
          typeof uid === "string" ? uid : (this.#input.createEventId ?? (() => createBatchId(this.#ctx.nowMs())))(),
      },
      context: context.active(),
    })
  }

  /** Telemetry never throws into the agent loop: a failing projection or emit is diagnosed and dropped. */
  #capture(message: TelemetryCaptureMessage): void {
    if (this.#stopped) return
    this.#guard("telemetry_capture_failed", () => this.#captureUnguarded(message))
  }

  #captureUnguarded(message: TelemetryCaptureMessage): void {
    const properties = message.properties ?? {}
    const project = this.#input.project
    const eventId = properties["event_id"]
    // `session.id` and every other attribute come from the caller's projection (the per-event allowlist).
    // The record's identity keys go last, uid then session, the order the collector's shared fixture pins.
    const { "session.id": session, ...projected } = project(message.event, properties)
    this.#emit(message.event, {
      ...projected,
      ...(typeof eventId === "string" && eventId.length > 0 ? { "log.record.uid": eventId } : {}),
      ...(session === undefined ? {} : { "session.id": session }),
    })
  }

  #onAppended(writer: SpoolWriter): void {
    if (writer.records < (this.#input.flushAt ?? 20) && writer.bytes < SEAL_BYTES) return
    this.#seal(writer)
    void this.#batches.pump()
  }

  /** `beforeSeal` runs before the batch becomes visible, so a concurrent pump can never claim it first. */
  #seal(writer: SpoolWriter, beforeSeal?: (batchId: string) => void): string | undefined {
    let sealed: string | undefined
    this.#guard("telemetry_spool_write_failed", () => {
      const batchId = createBatchId(this.#ctx.nowMs())
      const bytes = writer.bytes
      beforeSeal?.(batchId)
      if (writer.seal(batchId) === null) return
      this.#cap.sealed(writer.signal, batchId, bytes)
      sealed = batchId
    })
    return sealed
  }

  #reportDrops(): void {
    // `cause`, not `reason`: the collector's field-name rule forbids the `reason` suffix
    this.#drops.drain((reason, count) =>
      this.#emit("client_dropped", { "omo.dropped.count": count, "omo.dropped.cause": reason }),
    )
  }

  /** Consent withdrawn mid-run: close this process's files, then purge the whole spool. */
  #purge(): void {
    this.#guard("telemetry_spool_write_failed", () => {
      this.#providers.logWriter.discard()
      this.#providers.spanWriter.discard()
      const report = purgeReport(this.#input.diagnostics, this.#input.source ?? "otlp")
      if (purgeSpool(this.#ctx.dir, this.#input.spoolRoot, report) === "refused")
        this.#report("telemetry_spool_purge_refused")
    })
  }

  async #flush(startCycle = () => this.#batches.newCycle()): Promise<void> {
    if (this.#stopped) return
    if (!this.#consent()) {
      this.#purge()
      return
    }
    await this.#started
    if (this.#stopped) return
    startCycle()
    this.#reportDrops()
    this.#seal(this.#providers.logWriter)
    this.#seal(this.#providers.spanWriter)
    await this.#batches.pump()
  }

  async #shutdown(): Promise<void> {
    if (this.#stopped) return
    for (const timer of this.#timers) timer.cancel()
    // The cap is measured from this call: the deadline is armed before the flush runs, so the
    // flush's synchronous seal and claim work counts against the cap instead of delaying its start,
    // and it fires early enough to leave room for releasing the in-flight claim and closing files.
    // These two delays must stay the first timers armed after shutdown() and in this order (flush
    // deadline, then cap): otlp-spool-recovery.test.ts identifies them by arm position.
    const cap = this.#input.shutdownTimeoutMs ?? 2_000
    const flushEnds = delay(Math.max(0, cap - Math.min(SHUTDOWN_CLEANUP_RESERVE_MS, cap / 10)))
    const capEnds = delay(cap)
    await Promise.race([this.#flush(), flushEnds.elapsed])
    this.#stopped = true
    await this.#batches.stop(capEnds.elapsed)
    flushEnds.cancel()
    capEnds.cancel()
    this.#providers.shutdown()
  }
}
