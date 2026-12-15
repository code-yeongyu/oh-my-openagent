import type { SendResult } from "./otlp-batch-sender"
import { TelemetryDeliveryError } from "./telemetry-delivery-error"
import type { TelemetryCaptureMessage } from "./types"

export type AcknowledgedCaptureDeps = {
  readonly stopped: () => boolean
  readonly started: Promise<void>
  readonly spooledRecords: () => number
  readonly capture: (message: TelemetryCaptureMessage) => void
  readonly sealReserved: () => string | undefined
  readonly sendNow: (batchId: string) => Promise<SendResult>
}

/**
 * The acknowledged capture: the record is appended like any other, its log file is sealed into a batch of its
 * own, and that batch is sent at once. Resolves only on the collector's 2xx; otherwise rejects, and the batch
 * stays spooled for the regular pump (the record keeps its event id, so a caller's own retry dedupes downstream).
 */
export async function captureAcknowledged(
  deps: AcknowledgedCaptureDeps,
  message: TelemetryCaptureMessage,
): Promise<void> {
  if (deps.stopped()) throw notDelivered("transport is shut down")
  await deps.started
  const before = deps.spooledRecords()
  deps.capture(message)
  if (deps.spooledRecords() === before) throw notDelivered("record was not spooled")
  const batchId = deps.sealReserved()
  if (batchId === undefined) throw notDelivered("batch was not sealed")
  const result = await deps.sendNow(batchId)
  if (result !== "accepted") throw deliveryError(result)
}

function notDelivered(reason: string): TelemetryDeliveryError {
  return new TelemetryDeliveryError(undefined, new Error(`OTLP ${reason}`))
}

/** `rejected` is the collector refusing the request itself (400/413, or a corrupt batch): never retryable. */
function deliveryError(result: Exclude<SendResult, "accepted">): TelemetryDeliveryError {
  const cause = new Error(`OTLP send ended as ${result}`)
  if (result === "rejected") return new TelemetryDeliveryError(400, cause)
  if (result === "unauthorized") return new TelemetryDeliveryError(401, cause)
  return new TelemetryDeliveryError(undefined, cause)
}
