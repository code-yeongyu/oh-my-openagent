import type {
  TelemetryCaptureMessage,
  TelemetryDiagnosticInput,
  TelemetryEnv,
  TelemetryTransport,
  TelemetryTransportFactory,
} from "@oh-my-opencode/telemetry-core"
import { createLazyPostHogTransportFactory, type PostHogRuntime } from "./lazy-posthog"
import { platform } from "node:os"
import { isOtlpEvent } from "./otlp-events"

export type TransportInput = {
  readonly env: TelemetryEnv
  readonly consent: () => boolean
  readonly diagnostics?: (input: TelemetryDiagnosticInput) => void
  readonly source?: string
  /** PostHog runtime override for tests; defaults to the `#omo-telemetry-posthog-runtime` sidecar. */
  readonly load?: () => Promise<PostHogRuntime>
  /**
   * The dual-send dedupe (#15811): true while the native PostHog transport is live. The OTLP sidecar
   * stamps omo.native_delivered on each record while this reads true, so the collector's PostHog relay
   * does not mirror the record the native sink already delivered. While it reads false (the sidecar
   * never loaded) records stay unmarked and the relayed copy stays that session's only PostHog row.
   */
  readonly isNativeDelivered?: () => boolean
}

let runtime: Promise<typeof import("#omo-telemetry-otlp-runtime")> | undefined

export function createSenpiTelemetryTransportFactory(input: TransportInput): TelemetryTransportFactory {
  const nativeDelivered = { current: false }
  return createLazyPostHogTransportFactory({
    ...input,
    isOtlpEvent,
    loadOtlp: (message) =>
      createSenpiOtlpTransport({ ...input, isNativeDelivered: () => nativeDelivered.current }, message),
    onNativeTransportReady: () => {
      nativeDelivered.current = true
    },
  })
}

/** The sidecar resolves install credentials only after consent; failures stay on the OTLP branch. */
export async function createSenpiOtlpTransport(
  input: TransportInput,
  message: TelemetryCaptureMessage,
): Promise<TelemetryTransport | null> {
  if (!isOtlpEvent(message.event)) return null
  if (!["darwin", "linux", "win32", "android"].includes(platform())) return null
  runtime ??= import("#omo-telemetry-otlp-runtime").catch((error: unknown) => {
    runtime = undefined
    throw error
  })
  return (await runtime).createSenpiOtlpTransport(input, message)
}
