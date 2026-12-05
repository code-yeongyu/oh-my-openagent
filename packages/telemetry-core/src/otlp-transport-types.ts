import type { Tracer } from "@opentelemetry/api"
import type { InstrumentationScope, OtelClock } from "./otel-time"
import type { OtlpWireProjection } from "./otlp-config"
import type { ResourceAttributes } from "./otlp-encode"
import type { IngestKeySource, OtlpFetch } from "./otlp-http"
import type { SpanAllowlist } from "./otlp-wal"
import type {
  TelemetryCaptureMessage,
  TelemetryDiagnosticInput,
  TelemetryEnv,
  TelemetryTransport,
  TurnTracing,
} from "./types"

export type CreateOtlpTelemetryTransportInput = {
  readonly productEnvPrefix: string
  /** A fixed key, or a provider asked before every send; null from it keeps the spool waiting (see IngestKeySource). */
  readonly ingestKey: IngestKeySource
  readonly spoolDir: string
  /** Required: the opt-out purge refuses a spool dir whose real path is not strictly below this one's. */
  readonly spoolRoot: string
  readonly resource: ResourceAttributes
  readonly scope: InstrumentationScope
  readonly env?: TelemetryEnv
  readonly endpoint?: string
  /**
   * Required: the schema artifact's per-event allowlist, mapping each allowlisted property to its
   * wire key and dropping everything else. There is no default, so a caller cannot ship unlisted properties.
   */
  readonly project: OtlpWireProjection
  /** Required: the schema artifact's span allowlist, span name -> the attribute keys it may carry. */
  readonly spans: SpanAllowlist
  readonly consent?: () => boolean
  readonly diagnostics?: (input: TelemetryDiagnosticInput) => void
  readonly source?: string
  readonly fetch?: OtlpFetch
  /** Per-request deadline, response body included (default 10 s). */
  readonly requestTimeoutMs?: number
  readonly leaseRenewIntervalMs?: number
  readonly sleep?: (ms: number, abort: AbortSignal) => Promise<void>
  readonly random?: () => number
  readonly nowMs?: () => number
  readonly clock?: OtelClock
  readonly isPidAlive?: (pid: number) => boolean
  readonly pid?: number
  readonly bootId?: string
  readonly createEventId?: () => string
  readonly autoStart?: boolean
  readonly flushAt?: number
  readonly flushIntervalMs?: number
  readonly sweepIntervalMs?: number
  /** Runs `run` every `ms`; the default is an unref'd `setInterval`, so the timers never keep the host alive. */
  readonly scheduleEvery?: (run: () => Promise<void>, ms: number) => { readonly cancel: () => void }
  readonly shutdownTimeoutMs?: number
  readonly capBytes?: number
  readonly maxAgeMs?: number
}

export type OtlpTelemetryTransport = TelemetryTransport & {
  readonly sampling: { readonly rawTurnRate: 1 }
  /** The only direct API: spans, filtered by `spans`. Log records reach the wire only through `capture`. */
  readonly tracer: Tracer
  /** Turn spans for the session adapter, through `tracer` and filtered by `spans`. */
  readonly traces: TurnTracing
  readonly endpoint: string
  /** Resolves only on the collector's 2xx for a request carrying this record; rejects with TelemetryDeliveryError. */
  readonly captureImmediate: (message: TelemetryCaptureMessage) => Promise<void>
  readonly ready: Promise<void>
  readonly flush: () => Promise<void>
  readonly sweep: () => void
  readonly droppedEvents: () => number
}
