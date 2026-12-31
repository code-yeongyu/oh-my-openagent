import type { DreamOrigin } from "@oh-my-opencode/memory-core"
import type { OmoMemorySettings } from "@oh-my-opencode/omo-config-core"

/** Unreflected-volume floor for transcript-driven automatic dream origins, in UTF-8 bytes (plan todo 24). */
export const DREAM_VOLUME_GATE_BYTES = 8192

/**
 * Pressure dreams keep their own short spacing instead of `min_hours_between` (#15054): an idle dream that
 * ended `no_changes` must not hold pressure back for a day. A pressure miss blocks the same system tree
 * even after this spacing elapses.
 */
const PRESSURE_DREAM_SPACING_MS = 3_600_000

export interface DreamTriggerSettings {
  readonly enabled: boolean
  readonly idleMinutes: number
  readonly minHoursBetween: number
  readonly shutdownLaunch: boolean
  readonly autoSelectMax: number
  readonly autoSelectMaxChars: number
}

export const DEFAULT_DREAM_TRIGGER_SETTINGS: DreamTriggerSettings = {
  enabled: true,
  idleMinutes: 30,
  minHoursBetween: 24,
  shutdownLaunch: true,
  autoSelectMax: 5,
  autoSelectMaxChars: 150000,
}

/** Resolved dream policy for the bound identity: per-agent overrides win field by field. */
export function resolveDreamTriggerSettings(settings: OmoMemorySettings, agentName?: string): DreamTriggerSettings {
  const base = settings.dream
  const override = agentName === undefined ? undefined : settings.agents[agentName]?.dream
  return {
    enabled: override?.enabled ?? base.enabled,
    idleMinutes: override?.idle_minutes ?? base.idle_minutes,
    minHoursBetween: override?.min_hours_between ?? base.min_hours_between,
    shutdownLaunch: override?.shutdown_launch ?? base.shutdown_launch,
    autoSelectMax: override?.auto_select_max ?? base.auto_select_max,
    autoSelectMaxChars: override?.auto_select_max_chars ?? base.auto_select_max_chars,
  }
}

export type DreamGateRejection =
  "unchanged_system" | "disabled" | "shutdown_disabled" | "too_soon" | "insufficient_volume"

export type DreamGateDecision =
  { readonly allowed: true } | { readonly allowed: false; readonly rejection: DreamGateRejection }

/** Lazily probed gate inputs so an early rejection never pays for a later probe. */
export interface DreamGateProbe {
  readonly nowMs: number
  readonly lastDreamAtMs: () => Promise<number | null>
  readonly pressureMissUnchanged?: () => Promise<boolean>
  readonly unreflectedBytes: () => Promise<number>
}

/**
 * The single dream gate evaluation. Manual bypasses every automatic gate. Pressure applies
 * dream.enabled and its own one-hour spacing, but not min_hours_between or transcript volume. Idle and
 * shutdown additionally require unreflected volume strictly greater than 8192 bytes, while
 * shutdown also requires shutdown_launch.
 */
export async function evaluateDreamGates(
  origin: DreamOrigin,
  settings: DreamTriggerSettings,
  probe: DreamGateProbe,
): Promise<DreamGateDecision> {
  if (origin === "manual") return { allowed: true }
  if (!settings.enabled) return { allowed: false, rejection: "disabled" }
  if (origin === "shutdown" && !settings.shutdownLaunch) return { allowed: false, rejection: "shutdown_disabled" }
  const lastDreamAtMs = await probe.lastDreamAtMs()
  const spacingMs = origin === "pressure" ? PRESSURE_DREAM_SPACING_MS : settings.minHoursBetween * 3_600_000
  if (lastDreamAtMs !== null && probe.nowMs - lastDreamAtMs <= spacingMs) {
    return { allowed: false, rejection: "too_soon" }
  }
  if (origin === "pressure" && (await probe.pressureMissUnchanged?.())) {
    return { allowed: false, rejection: "unchanged_system" }
  }
  if (origin !== "pressure" && (await probe.unreflectedBytes()) <= DREAM_VOLUME_GATE_BYTES) {
    return { allowed: false, rejection: "insufficient_volume" }
  }
  return { allowed: true }
}
