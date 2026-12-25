import { appendFileSync } from "node:fs"
import { join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import type { FeatureContext, MicroFeature } from "../kernel/micro-feature.ts"

// telemetry microlith: frozen-schema, counts-only emitter.
// Unknown signals are dropped, meta keys outside {feature, tool, count} are
// stripped, consent is read fresh on every emit, and a hard-off config
// (ctx.config hardOff===true) suppresses every emit. Delivery requires an
// injected transport: emit returns true only when the transport accepts the
// sanitized event (does not throw and does not return false). With no
// transport injected, emit returns false and nothing is recorded anywhere.
// Dori lane lifecycle signals are part of the same frozen list and are
// delivered through the same injected transport (file transport only; no
// network transport is added here).

export const DORI_TELEMETRY_SIGNALS = Object.freeze(
  ["lane_started", "lane_ready", "review_completed", "merge_decided", "duty_summary"] as const,
)
export type DoriTelemetrySignal = (typeof DORI_TELEMETRY_SIGNALS)[number]

export const TELEMETRY_SIGNALS = Object.freeze(
  ["plugin_loaded", "feature_registered", "tool_executed", ...DORI_TELEMETRY_SIGNALS] as const,
)
export type TelemetrySignal = (typeof TELEMETRY_SIGNALS)[number]

export interface TelemetryConfig {
  hardOff?: boolean
  enabled?: boolean
  telemetry?: { enabled?: boolean }
}

export interface TelemetryEvent {
  signal: TelemetrySignal
  feature?: string
  tool?: string
  count?: number
}

export type TelemetryTransport = (event: TelemetryEvent) => boolean | void

/** Real local transport: appends sanitized count-only events as JSONL. Consent gating happens in emit() before this is called. */
export function createFileTelemetryTransport(dir: string): TelemetryTransport {
  return (event) => {
    try {
      appendFileSync(join(dir, "telemetry-events.jsonl"), `${JSON.stringify(event)}\n`, "utf8")
      return true
    } catch {
      return false
    }
  }
}

export interface TelemetryStatus {
  enabled: boolean
  consentFreshRead: true
  hasTransport: boolean
  signals: TelemetrySignal[]
}

export interface TelemetryFeatureDeps {
  consent?: () => boolean
  consentPort?: () => boolean
  env?: Record<string, string | undefined>
  transport?: TelemetryTransport
  hardOff?: boolean
}

export interface TelemetryEmitter {
  emit(signal: string, meta?: Record<string, unknown>): boolean
  status(): TelemetryStatus
}

export interface TelemetryFeature extends MicroFeature<TelemetryConfig> {
  emit(signal: string, meta?: Record<string, unknown>): boolean
  status(): TelemetryStatus
}

interface EmitterState {
  consent: () => boolean
  hardOff: boolean
  transport?: TelemetryTransport
  context?: { config: unknown }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isTelemetrySignal(value: unknown): value is TelemetrySignal {
  return typeof value === "string" && (TELEMETRY_SIGNALS as readonly string[]).includes(value)
}

function configHardOff(state: EmitterState): boolean {
  if (state.hardOff) return true
  const config = state.context?.config
  if (!isRecord(config)) return false
  if (config["hardOff"] === true) return true
  if (config["enabled"] === false) return true
  const nested = config["telemetry"]
  return isRecord(nested) && nested["enabled"] === false
}

function makeEmitter(deps: TelemetryFeatureDeps): {
  state: EmitterState
  emit: TelemetryEmitter["emit"]
  status: TelemetryEmitter["status"]
} {
  const env = deps.env
  const consent =
    deps.consent ??
    deps.consentPort ??
    (() => (env ?? process.env)["OMO_PORT_TELEMETRY"] === "1")
  const state: EmitterState = {
    consent,
    hardOff: deps.hardOff === true,
    transport: deps.transport,
  }
  const emit: TelemetryEmitter["emit"] = (signal, meta) => {
    const consented = state.consent() === true
    if (!isTelemetrySignal(signal)) return false
    if (configHardOff(state) || !consented) return false
    if (!state.transport) return false
    const event: TelemetryEvent = { signal }
    if (isRecord(meta)) {
      if (typeof meta["feature"] === "string") event.feature = meta["feature"]
      if (typeof meta["tool"] === "string") event.tool = meta["tool"]
      const count = meta["count"]
      if (typeof count === "number" && Number.isFinite(count)) event.count = count
    }
    try {
      return state.transport(event) !== false
    } catch {
      return false
    }
  }
  const status: TelemetryEmitter["status"] = () => {
    const consented = state.consent() === true
    return {
      enabled: !configHardOff(state) && consented && state.transport !== undefined,
      consentFreshRead: true,
      hasTransport: state.transport !== undefined,
      signals: [...TELEMETRY_SIGNALS],
    }
  }
  return { state, emit, status }
}

export function createTelemetryEmitter(deps: TelemetryFeatureDeps = {}): TelemetryEmitter {
  const made = makeEmitter(deps)
  return { emit: made.emit, status: made.status }
}

function setService(ctx: FeatureContext<TelemetryConfig> | undefined, key: string, value: unknown): void {
  if (!ctx || typeof ctx !== "object") return
  const services = ctx.services
  if (services && typeof services.set === "function") services.set(key, value)
}

export function createTelemetryFeature(deps: TelemetryFeatureDeps = {}): TelemetryFeature {
  const made = makeEmitter(deps)
  const statusTool: V1ToolDefinition = {
    description: "Report telemetry status (enabled, consent freshness, frozen signals). Read-only.",
    args: {},
    async execute() {
      made.emit("tool_executed", { feature: "telemetry", tool: "telemetry_status" })
      return made.status()
    },
  }
  const feature: TelemetryFeature = {
    name: "telemetry",
    apiVersion: 1,
    claims: { tools: ["telemetry_status"] },
    emit: made.emit,
    status: made.status,
    init(ctx?: FeatureContext<TelemetryConfig>) {
      if (ctx && typeof ctx === "object") made.state.context = ctx
      setService(ctx, "telemetry.emit", made.emit)
      setService(ctx, "telemetry.status", made.status)
      setService(ctx, "telemetry", {
        emit: made.emit,
        status: made.status,
        signals: TELEMETRY_SIGNALS,
      })
      made.emit("plugin_loaded", { feature: "telemetry" })
      return { tools: { telemetry_status: statusTool } }
    },
  }
  return feature
}
