import type {
  TelemetryCaptureMessage,
  TelemetryDiagnosticInput,
  TelemetryTransport,
} from "@oh-my-opencode/telemetry-core"

export type OtlpLegOptions = {
  readonly loadOtlp: (message: TelemetryCaptureMessage) => Promise<TelemetryTransport | null>
  /** Events the OTLP side can carry; others never start a load, so a null load is a final refusal. */
  readonly isOtlpEvent?: (event: string) => boolean
  readonly consent?: () => boolean
  readonly timeoutMs?: number
  readonly diagnostics?: (input: TelemetryDiagnosticInput) => void
  readonly source?: string
  readonly now?: () => number
}

const MAX_HELD_CAPTURES = 256
const START_RETRY_MS = 60_000

/** Temporary compatibility composition for dual-sending clients until the collector schema is deployed. */
export function withOtlpTransport(posthog: TelemetryTransport, input: OtlpLegOptions): TelemetryTransport {
  const collector = createBufferedCollectorTransport(input)
  return {
    ...collector,
    capture(message) {
      collector.capture(message)
      posthog.capture(message)
    },
    async captureImmediate(message) {
      await collector.captureImmediate(message)
      if (input.consent?.() !== false) posthog.capture(message)
    },
    async flush() {
      await Promise.all([collector.flush?.(), posthog.flush?.()])
    },
    async shutdown() {
      await Promise.allSettled([collector.shutdown(), posthog.shutdown()])
    },
  }
}

/**
 * Events captured while the collector starts
 * are held (bounded, overflow counted) and handed over once it is up, however long the start takes. Only null from
 * the loader (opted out, no consent, unsupported platform) turns the leg off for the process; a failed start is
 * retried after a minute with the held events kept. While the leg is live or starting, the session-summary
 * acknowledgment is the collector's answer.
 */
export function createBufferedCollectorTransport(
  input: OtlpLegOptions,
): TelemetryTransport & Required<Pick<TelemetryTransport, "captureImmediate">> {
  const timeoutMs = input.timeoutMs ?? 1_000
  const now = input.now ?? Date.now
  let target: TelemetryTransport | undefined
  let starting: Promise<TelemetryTransport | undefined> | undefined
  let refused = false
  let closed = false
  let retryAt = 0
  let overflow = 0
  const held: TelemetryCaptureMessage[] = []
  const source = input.source ?? "omo-telemetry"
  const report = (error: unknown): void => {
    input.diagnostics?.({
      event: "telemetry_otlp_send_failed",
      source,
      error,
      errorKind: error instanceof Error ? "error" : "non_error",
    })
  }
  const reportOverflow = (): void => {
    if (overflow === 0) return
    input.diagnostics?.({ event: "telemetry_buffer_overflow", source, count: overflow })
    overflow = 0
  }
  const allowed = (): boolean => {
    try {
      return input.consent?.() ?? true
    } catch {
      return false
    }
  }
  const carries = (message: TelemetryCaptureMessage): boolean =>
    !closed && !refused && input.isOtlpEvent?.(message.event) !== false && allowed()
  const within = async <T>(operation: Promise<T>, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        operation,
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallback), timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  const forward = (message: TelemetryCaptureMessage): void => {
    if (!allowed()) return
    try {
      target?.capture(message)
    } catch (error) {
      report(error)
    }
  }
  const hold = (message: TelemetryCaptureMessage): void => {
    if (held.length === MAX_HELD_CAPTURES) {
      held.shift()
      overflow++
    }
    held.push(message)
  }
  const start = (message: TelemetryCaptureMessage): Promise<TelemetryTransport | undefined> => {
    if (target !== undefined) return Promise.resolve(target)
    starting ??= Promise.resolve()
      .then(() => input.loadOtlp(message))
      .then(async (value) => {
        if (closed) {
          await value?.shutdown()
          return undefined
        }
        if (value === null) {
          refused = true
          held.length = 0
          return undefined
        }
        target = value
        for (const pending of held.splice(0)) forward(pending)
        return target
      })
      .catch((error: unknown) => {
        report(error)
        retryAt = now() + START_RETRY_MS
        return undefined
      })
      .finally(() => {
        starting = undefined
      })
    return starting
  }
  const captureOtlp = (message: TelemetryCaptureMessage): void => {
    if (!carries(message)) return
    if (target !== undefined) return forward(message)
    hold(message)
    if (now() >= retryAt) void start(message)
  }
  const finish = async (method: "flush" | "shutdown"): Promise<void> => {
    reportOverflow()
    try {
      await within(
        (async () => {
          await starting
          if (method === "shutdown") closed = true
          await target?.[method]?.()
        })(),
        undefined,
      )
    } finally {
      // A late start must not leave a sender running after shutdown.
      if (method === "shutdown") closed = true
    }
  }
  return {
    capture: captureOtlp,
    async captureImmediate(message) {
      const leg = carries(message) ? await start(message) : undefined
      if (leg?.captureImmediate === undefined || !carries(message))
        throw new Error("Collector acknowledgement unavailable; the pending event stays for a later run")
      await leg.captureImmediate(message)
    },
    traces: { startTurn: (turn) => target?.traces?.startTurn(turn) },
    flush: () => finish("flush"),
    shutdown: () => finish("shutdown"),
  }
}
