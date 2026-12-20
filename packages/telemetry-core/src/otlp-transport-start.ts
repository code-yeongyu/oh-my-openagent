import { isOtlpTransportAllowed } from "./otlp-gate"
import { purgeOnOptOut } from "./otlp-spool-purge"
import type { CreateOtlpTelemetryTransportInput, OtlpTelemetryTransport } from "./otlp-transport-types"

/** The collector transport, or null whenever an opt-out applies or consent is not given. */
export async function createOtlpTelemetryTransport(
  input: CreateOtlpTelemetryTransportInput,
): Promise<OtlpTelemetryTransport | null> {
  if (!isOtlpTransportAllowed(input)) {
    purgeOnOptOut(input)
    return null
  }
  const { startOtlpTransport } = await import("./otlp-sender")
  return startOtlpTransport(input)
}
