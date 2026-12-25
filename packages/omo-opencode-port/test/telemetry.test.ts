// given / when / then
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import {
  createFileTelemetryTransport,
  createTelemetryEmitter,
  createTelemetryFeature,
  DORI_TELEMETRY_SIGNALS,
  TELEMETRY_SIGNALS,
  type TelemetryEvent,
  type TelemetryFeature,
  type TelemetryTransport,
} from "../src/features/telemetry.ts"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { Registration } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

type EmitFn = (signal: string, meta?: Record<string, unknown>) => boolean

function collector(): { events: TelemetryEvent[]; transport: TelemetryTransport } {
  const events: TelemetryEvent[] = []
  return {
    events,
    transport: (event) => {
      events.push(event)
    },
  }
}

async function initFeature(
  feature: TelemetryFeature,
  durableConfig?: Record<string, unknown>,
): Promise<{ registration: Registration; emit: EmitFn }> {
  const composed = createFeatureContext({
    client: createFakeHost(),
    directory: "/tmp",
    worktree: "/tmp",
    ...(durableConfig ? { durableConfig } : {}),
  })
  const ctx = composed.forFeature(feature)
  const registration = await feature.init(ctx)
  const emit = ctx.services.get("telemetry.emit") as EmitFn
  return { registration, emit }
}

function statusTool(registration: Registration): {
  execute(args: Record<string, unknown>, ctx: { sessionID: string }): Promise<unknown>
} {
  const raw: unknown = registration.tools?.["telemetry_status"]
  if (typeof raw !== "object" || raw === null) throw new Error("missing telemetry_status")
  const execute = (raw as Record<string, unknown>)["execute"]
  if (typeof execute !== "function") throw new Error("telemetry_status has no execute")
  return { execute: execute as (a: Record<string, unknown>, c: { sessionID: string }) => Promise<unknown> }
}

describe("telemetry microlith", () => {
  test("#given frozen signals #when inspected #then exact frozen list", () => {
    // given / when / then
    expect(TELEMETRY_SIGNALS).toEqual(["plugin_loaded", "feature_registered", "tool_executed", "lane_started", "lane_ready", "review_completed", "merge_decided", "duty_summary"])
    expect(Object.isFrozen(TELEMETRY_SIGNALS)).toBe(true)
    const { transport } = collector()
    const feature = createTelemetryFeature({ consent: () => true, transport })
    expect(feature.name).toBe("telemetry")
    expect(feature.claims?.tools).toEqual(["telemetry_status"])
  })

  test("#given consent on and transport #when init #then plugin_loaded delivered", async () => {
    // given
    const { events, transport } = collector()
    // when
    await initFeature(createTelemetryFeature({ consent: () => true, transport }))
    // then
    expect(events).toEqual([{ signal: "plugin_loaded", feature: "telemetry" }])
  })

  test("#given consent on and transport #when emit unknown signal #then dropped", async () => {
    // given
    const { events, transport } = collector()
    const { emit } = await initFeature(createTelemetryFeature({ consent: () => true, transport }))
    events.length = 0
    // when
    const emitted = emit("user_secret_action", { feature: "x", path: "/home/evil" })
    // then
    expect(emitted).toBe(false)
    expect(events).toHaveLength(0)
  })

  test("#given consent on and transport #when emit known signal with extra meta #then extra keys stripped exactly", async () => {
    // given
    const { events, transport } = collector()
    const { emit } = await initFeature(createTelemetryFeature({ consent: () => true, transport }))
    events.length = 0
    // when
    const emitted = emit("tool_executed", {
      feature: "account",
      tool: "account_status",
      count: 2,
      path: "/home/supreme/secret",
      userId: "u-1",
      token: "must-not-leak",
    })
    // then
    expect(emitted).toBe(true)
    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({ signal: "tool_executed", feature: "account", tool: "account_status", count: 2 })
    expect(Object.keys(events[0] ?? {}).sort()).toEqual(["count", "feature", "signal", "tool"])
    expect(JSON.stringify(events)).not.toContain("must-not-leak")
    expect(JSON.stringify(events)).not.toContain("/home/supreme")
  })

  test("#given consent toggles between emits #when emit #then consent is read fresh each time", async () => {
    // given
    let allowed = false
    const { events, transport } = collector()
    const feature = createTelemetryFeature({ consent: () => allowed, transport })
    const { emit } = await initFeature(feature)
    // when / then: off, on, off
    expect(emit("plugin_loaded")).toBe(false)
    expect(events).toHaveLength(0)
    allowed = true
    expect(emit("plugin_loaded")).toBe(true)
    expect(events).toHaveLength(1)
    allowed = false
    expect(emit("feature_registered")).toBe(false)
    expect(events).toHaveLength(1)
  })

  test("#given consent on but no transport #when emit and status #then emit false and disabled", async () => {
    // given
    const feature = createTelemetryFeature({ consent: () => true })
    const { registration, emit } = await initFeature(feature)
    // when
    const emitted = emit("plugin_loaded", { feature: "telemetry" })
    const out = await statusTool(registration).execute({}, { sessionID: "s1" })
    // then
    expect(emitted).toBe(false)
    expect(out).toEqual({
      enabled: false,
      consentFreshRead: true,
      hasTransport: false,
      signals: ["plugin_loaded", "feature_registered", "tool_executed", "lane_started", "lane_ready", "review_completed", "merge_decided", "duty_summary"],
    })
  })

  test("#given transport throws or returns false #when emit #then emit false", () => {
    // given
    let attempts = 0
    const throwing = createTelemetryEmitter({
      consent: () => true,
      transport: () => {
        attempts += 1
        throw new Error("down")
      },
    })
    const rejecting = createTelemetryEmitter({ consent: () => true, transport: () => false })
    // when / then
    expect(throwing.emit("plugin_loaded")).toBe(false)
    expect(attempts).toBe(1)
    expect(rejecting.emit("plugin_loaded")).toBe(false)
  })

  test("#given standalone emitter with transport #when emit #then delivered and status enabled", () => {
    // given
    const { events, transport } = collector()
    const emitter = createTelemetryEmitter({ consent: () => true, transport })
    // when
    const emitted = emitter.emit("feature_registered", { feature: "account", count: 1 })
    // then
    expect(emitted).toBe(true)
    expect(events).toEqual([{ signal: "feature_registered", feature: "account", count: 1 }])
    expect(emitter.status()).toEqual({
      enabled: true,
      consentFreshRead: true,
      hasTransport: true,
      signals: ["plugin_loaded", "feature_registered", "tool_executed", "lane_started", "lane_ready", "review_completed", "merge_decided", "duty_summary"],
    })
  })

  test("#given default env consent and transport #when OMO_PORT_TELEMETRY toggles #then emit follows fresh env read", async () => {
    // given
    const original = process.env["OMO_PORT_TELEMETRY"]
    try {
      const { events, transport } = collector()
      const { emit } = await initFeature(createTelemetryFeature({ transport }))
      events.length = 0
      // when / then
      process.env["OMO_PORT_TELEMETRY"] = "0"
      expect(emit("plugin_loaded")).toBe(false)
      process.env["OMO_PORT_TELEMETRY"] = "1"
      expect(emit("plugin_loaded")).toBe(true)
      expect(events).toHaveLength(1)
    } finally {
      if (original === undefined) delete process.env["OMO_PORT_TELEMETRY"]
      else process.env["OMO_PORT_TELEMETRY"] = original
    }
  })

  test("#given telemetry_status #when consent on and transport #then enabled with fresh-read flag and signals", async () => {
    // given
    const { transport } = collector()
    const { registration } = await initFeature(createTelemetryFeature({ consent: () => true, transport }))
    // when
    const out = await statusTool(registration).execute({}, { sessionID: "s1" })
    // then
    expect(out).toEqual({
      enabled: true,
      consentFreshRead: true,
      hasTransport: true,
      signals: ["plugin_loaded", "feature_registered", "tool_executed", "lane_started", "lane_ready", "review_completed", "merge_decided", "duty_summary"],
    })
  })

  test("#given telemetry_status #when executed #then tool_executed delivered", async () => {
    // given
    const { events, transport } = collector()
    const { registration } = await initFeature(createTelemetryFeature({ consent: () => true, transport }))
    events.length = 0
    // when
    await statusTool(registration).execute({}, { sessionID: "s1" })
    // then
    expect(events).toEqual([{ signal: "tool_executed", feature: "telemetry", tool: "telemetry_status" }])
  })

  test("#given ctx.config hardOff true #when emit and status #then never emits and disabled", async () => {
    // given
    const { events, transport } = collector()
    const feature = createTelemetryFeature({ consent: () => true, transport })
    const { registration, emit } = await initFeature(feature, { telemetry: { hardOff: true } })
    // when
    const emitted = emit("plugin_loaded", { feature: "telemetry" })
    const out = await statusTool(registration).execute({}, { sessionID: "s1" })
    // then
    expect(emitted).toBe(false)
    expect(events).toHaveLength(0)
    expect(out).toEqual({
      enabled: false,
      consentFreshRead: true,
      hasTransport: true,
      signals: ["plugin_loaded", "feature_registered", "tool_executed", "lane_started", "lane_ready", "review_completed", "merge_decided", "duty_summary"],
    })
  })
})

describe("telemetry dori signals", () => {
  test("#given consent on and fake transport #when emit each dori signal #then each recorded sanitized", async () => {
    // given
    const { events, transport } = collector()
    const feature = createTelemetryFeature({ consent: () => true, transport })
    const { emit } = await initFeature(feature)
    events.length = 0
    // when
    const results = DORI_TELEMETRY_SIGNALS.map((signal) =>
      emit(signal, {
        feature: "dori-lanes",
        tool: "lane_start",
        count: 1,
        token: "must-not-leak",
        path: "/home/supreme/secret",
      }),
    )
    // then
    expect(DORI_TELEMETRY_SIGNALS).toEqual([
      "lane_started",
      "lane_ready",
      "review_completed",
      "merge_decided",
      "duty_summary",
    ])
    expect(Object.isFrozen(DORI_TELEMETRY_SIGNALS)).toBe(true)
    expect(results).toEqual([true, true, true, true, true])
    expect(events).toEqual(
      DORI_TELEMETRY_SIGNALS.map((signal) => ({
        signal,
        feature: "dori-lanes",
        tool: "lane_start",
        count: 1,
      })),
    )
    expect(JSON.stringify(events)).not.toContain("must-not-leak")
    expect(JSON.stringify(events)).not.toContain("/home/supreme")
    expect(feature.status().signals).toEqual([...TELEMETRY_SIGNALS])
  })

  test("#given ctx.config hardOff true #when emit each dori signal #then all suppressed and disabled", async () => {
    // given
    const { events, transport } = collector()
    const feature = createTelemetryFeature({ consent: () => true, transport })
    const { registration, emit } = await initFeature(feature, { telemetry: { hardOff: true } })
    events.length = 0
    // when
    const results = DORI_TELEMETRY_SIGNALS.map((signal) => emit(signal, { feature: "dori-lanes" }))
    const out = await statusTool(registration).execute({}, { sessionID: "s1" })
    // then
    expect(results).toEqual([false, false, false, false, false])
    expect(events).toHaveLength(0)
    expect(out).toEqual({
      enabled: false,
      consentFreshRead: true,
      hasTransport: true,
      signals: ["plugin_loaded", "feature_registered", "tool_executed", "lane_started", "lane_ready", "review_completed", "merge_decided", "duty_summary"],
    })
  })

  test("#given consent toggles #when emit dori signal #then consent is read fresh each time", () => {
    // given
    let allowed = false
    const { events, transport } = collector()
    const emitter = createTelemetryEmitter({ consent: () => allowed, transport })
    // when / then
    expect(emitter.emit("lane_started", { feature: "dori-lanes" })).toBe(false)
    expect(events).toHaveLength(0)
    allowed = true
    expect(emitter.emit("lane_ready", { feature: "dori-lanes" })).toBe(true)
    expect(events).toEqual([{ signal: "lane_ready", feature: "dori-lanes" }])
    allowed = false
    expect(emitter.emit("duty_summary", { feature: "dori-watchers" })).toBe(false)
    expect(events).toHaveLength(1)
  })

  test("#given file transport #when emit dori signals #then JSONL lines recorded", () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-port-telemetry-"))
    try {
      const emitter = createTelemetryEmitter({
        consent: () => true,
        transport: createFileTelemetryTransport(dir),
      })
      // when
      const results = [
        emitter.emit("lane_started", { feature: "dori-lanes", count: 1 }),
        emitter.emit("review_completed", { feature: "dori-gate" }),
        emitter.emit("merge_decided", { feature: "dori-gate", count: 1 }),
        emitter.emit("duty_summary", { feature: "dori-watchers" }),
      ]
      // then
      expect(results).toEqual([true, true, true, true])
      const lines = readFileSync(join(dir, "telemetry-events.jsonl"), "utf8")
        .trim()
        .split("\n")
      const parsed: unknown[] = lines.map((line): unknown => JSON.parse(line))
      expect(parsed).toEqual([
        { signal: "lane_started", feature: "dori-lanes", count: 1 },
        { signal: "review_completed", feature: "dori-gate" },
        { signal: "merge_decided", feature: "dori-gate", count: 1 },
        { signal: "duty_summary", feature: "dori-watchers" },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
