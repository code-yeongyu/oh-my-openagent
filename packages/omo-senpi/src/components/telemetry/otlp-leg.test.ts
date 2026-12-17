import { describe, expect, test } from "bun:test"
import type {
  TelemetryCaptureMessage,
  TelemetryDiagnosticInput,
  TelemetryTransport,
} from "@oh-my-opencode/telemetry-core"
import { createBufferedCollectorTransport, withOtlpTransport } from "./otlp-leg"

const event = (ordinal: number, name = "feature_used"): TelemetryCaptureMessage => ({
  distinctId: "synthetic",
  event: name,
  properties: { ordinal },
})

function recorder(overrides: Partial<TelemetryTransport> = {}) {
  const captured: TelemetryCaptureMessage[] = []
  const acked: TelemetryCaptureMessage[] = []
  const transport: TelemetryTransport = {
    capture: (message) => {
      captured.push(message)
    },
    captureImmediate: async (message) => {
      acked.push(message)
    },
    shutdown: async () => undefined,
    ...overrides,
  }
  return { transport, captured, acked }
}

function gate<T>() {
  let open: (value: T) => void = () => {
    throw new Error("gate opened before it was armed")
  }
  const opened = new Promise<T>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

describe("the collector leg", () => {
  test("a collector-only client retries the same held events without a second sender", async () => {
    const collector = recorder()
    let now = 0
    let attempts = 0
    const transport = createBufferedCollectorTransport({
      now: () => now,
      loadOtlp: async () => {
        if (++attempts === 1) throw new Error("collector unavailable")
        return collector.transport
      },
    })
    transport.capture(event(0))
    await transport.flush?.()
    transport.capture(event(1))
    expect(attempts).toBe(1)
    now += 60_000
    transport.capture(event(2))
    await transport.flush?.()
    await transport.captureImmediate(event(3, "session_summary"))
    expect(collector.captured).toEqual([event(0), event(1), event(2)])
    expect(collector.acked).toEqual([event(3, "session_summary")])
    await transport.shutdown()
  })
  test("#given a start slower than the flush bound #when it finally lands #then every event captured meanwhile reaches the collector in order", async () => {
    const posthog = recorder()
    const collector = recorder()
    const loaded = gate<TelemetryTransport>()
    const leg = withOtlpTransport(posthog.transport, { loadOtlp: () => loaded.opened, timeoutMs: 1 })

    leg.capture(event(0))
    leg.capture(event(1))
    await leg.flush?.()
    leg.capture(event(2))
    loaded.open(collector.transport)
    await leg.flush?.()

    expect(collector.captured).toEqual([event(0), event(1), event(2)])
    expect(posthog.captured).toEqual([event(0), event(1), event(2)])
    await leg.shutdown()
  })

  test("#given a live leg #when session_summary is acknowledged #then the collector's answer is the ack and PostHog still gets its copy", async () => {
    const posthog = recorder()
    const collector = recorder()
    const leg = withOtlpTransport(posthog.transport, { loadOtlp: async () => collector.transport })
    const summary = event(0, "session_summary")

    await leg.captureImmediate?.(summary)

    expect(collector.acked).toEqual([summary])
    expect(posthog.acked).toEqual([])
    expect(posthog.captured).toEqual([summary])
    await leg.shutdown()
  })

  test("#given the collector rejects the acknowledged send #when session_summary is acknowledged #then the rejection reaches the caller", async () => {
    const posthog = recorder()
    const refused = new Error("collector unavailable")
    const collector = recorder({ captureImmediate: () => Promise.reject(refused) })
    const leg = withOtlpTransport(posthog.transport, { loadOtlp: async () => collector.transport })

    await expect(leg.captureImmediate?.(event(0, "session_summary"))).rejects.toBe(refused)
    await leg.shutdown()
  })

  test("#given the loader refuses the leg (null) #when session_summary needs an ack #then it remains pending without a direct send", async () => {
    const posthog = recorder()
    const leg = withOtlpTransport(posthog.transport, { loadOtlp: async () => null })
    const summary = event(0, "session_summary")

    await expect(leg.captureImmediate?.(summary)).rejects.toThrow("Collector acknowledgement unavailable")
    expect(posthog.acked).toEqual([])
    expect(posthog.captured).toEqual([])
    await leg.shutdown()
  })

  test("withdrawing consent while the collector starts prevents an immediate send to either transport", async () => {
    const posthog = recorder()
    const collector = recorder()
    const loaded = gate<TelemetryTransport>()
    let allowed = true
    const leg = withOtlpTransport(posthog.transport, { loadOtlp: () => loaded.opened, consent: () => allowed })
    const result = leg.captureImmediate?.(event(0, "session_summary"))
    allowed = false
    loaded.open(collector.transport)
    await expect(result).rejects.toThrow("Collector acknowledgement unavailable")
    expect(collector.acked).toEqual([])
    expect(posthog.captured).toEqual([])
    await leg.shutdown()
  })

  test("#given more than 256 events while the leg starts #when it lands #then the newest 256 are delivered and the overflow is reported once", async () => {
    const diagnostics: TelemetryDiagnosticInput[] = []
    const collector = recorder()
    const loaded = gate<TelemetryTransport>()
    const leg = withOtlpTransport(recorder().transport, {
      loadOtlp: () => loaded.opened,
      diagnostics: (value) => {
        diagnostics.push(value)
      },
    })

    for (let ordinal = 0; ordinal < 260; ordinal++) leg.capture(event(ordinal))
    loaded.open(collector.transport)
    await leg.flush?.()

    expect(collector.captured).toEqual(Array.from({ length: 256 }, (_, i) => event(i + 4)))
    expect(diagnostics.filter((d) => d.event === "telemetry_buffer_overflow").map((d) => d.count)).toEqual([4])
    await leg.shutdown()
  })
})
