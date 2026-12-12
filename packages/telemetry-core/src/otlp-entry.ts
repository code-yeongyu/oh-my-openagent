import type { InspectedLogRecord, InspectedSpan } from "./otlp-inspect"
import type { Signal } from "./otlp-spool-file"

// The `@oh-my-opencode/telemetry-core/otlp` entry. It reads the opt-outs and consent with no OpenTelemetry or
// protobuf code loaded; only an enabled, consented run imports the sender. A disabled run creates nothing
// on disk and deletes what earlier consented runs left in the spool (see `purgeSpool` for the race rules).

export {
  DEFAULT_OTLP_ENDPOINT,
  isOtlpTelemetryEnabled,
  isWireAttributeKey,
  resolveOtlpEndpoint,
  type OtlpWireProjection,
  type WireAttributes,
} from "./otlp-config"
export type { CreateOtlpTelemetryTransportInput, OtlpTelemetryTransport } from "./otlp-transport-types"
export {
  invalidateInstallIngestKey,
  resolveInstallIngestKey,
  type IngestKeyProduct,
  type IngestKeyResult,
} from "./otlp-ingest-key"
export { createOtlpTelemetryTransport } from "./otlp-transport-start"
export {
  createDailyActiveCollectorTransport,
  projectDailyActive,
  type DailyActiveCollectorSpec,
} from "./otlp-daily-active"
export type { SpanAllowlist } from "./otlp-wal"
export type { InspectedAttributes, InspectedLogRecord, InspectedSpan } from "./otlp-inspect"

/** Decodes one captured OTLP request body (tests and tooling); the protobuf code loads only when this is called. */
export async function inspectOtlpRequest(
  signal: Signal,
  body: Uint8Array,
): Promise<{ readonly logs: InspectedLogRecord[]; readonly spans: InspectedSpan[] }> {
  const { inspectOtlpRequest: inspect } = await import("./otlp-inspect")
  return inspect(signal, body)
}
