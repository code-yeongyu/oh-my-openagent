import {
  type AuditEvent,
  type DesktopCapabilities,
  type EpochChanged,
  type StopPathStatus,
  UNKNOWN_AUDIT_VALUE,
} from "@oh-my-opencode/senpi-desktop-protocol"
import type { ActionReport, Disposition, MenuItem, OpenedSurface } from "../types"
import {
  INVALID,
  isAbsent,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  isStringList,
  optional,
  parseList,
} from "./primitives"

export function parseMenuItem(value: unknown): MenuItem | undefined {
  if (!isRecord(value) || !isString(value.title) || !isStringList(value.path)) return undefined
  if (!isBoolean(value.enabled) || !isBoolean(value.checked) || !isBoolean(value.hasSubmenu)) return undefined
  const shortcut = optional(value.shortcut, isString)
  if (shortcut === INVALID) return undefined
  return {
    title: value.title,
    path: value.path,
    enabled: value.enabled,
    checked: value.checked,
    hasSubmenu: value.hasSubmenu,
    shortcut,
  }
}

/** The seven valid (delivery, retry) pairs; anything else is malformed, never guessed. */
const DISPOSITIONS: ReadonlySet<string> = new Set([
  "not_delivered/safe",
  "not_delivered/after_user",
  "delivery_uncertain/unsafe",
  "delivery_uncertain/unknown",
  "delivered_unverified/unsafe",
  "delivered_verified/unsafe",
  "unknown/unknown",
])

export function parseDisposition(value: unknown): Disposition | undefined {
  if (!isRecord(value) || !isString(value.delivery) || !isString(value.retry)) return undefined
  if (!DISPOSITIONS.has(`${value.delivery}/${value.retry}`)) return undefined
  return { delivery: value.delivery, retry: value.retry } as Disposition
}

const ENGINE_EFFECTS: ReadonlySet<unknown> = new Set(["confirmed", "unverifiable", "no_change"])
const ROUTES: ReadonlySet<unknown> = new Set(["ax", "background_window", "background_pid", "foreground_hid"])
const FOCUS_RESTORATIONS: ReadonlySet<unknown> = new Set(["not_needed", "restored", "user_moved_on", "not_confirmed"])

function parseSurface(value: unknown): OpenedSurface | undefined {
  if (!isRecord(value) || !isString(value.kind)) return undefined
  const title = optional(value.title, isString)
  const windowId = optional(value.windowId, isString)
  const ref = optional(value.ref, isString)
  if (title === INVALID || windowId === INVALID || ref === INVALID) return undefined
  return { kind: value.kind, title, windowId, ref }
}

/** An engine `ActionReport`; `refused` is SDK-only, so an engine reply carrying it is malformed. */
export function parseActionReport(value: unknown): ActionReport | undefined {
  if (!isRecord(value)) return undefined
  const disposition = parseDisposition(value.disposition)
  if (
    disposition === undefined ||
    !ENGINE_EFFECTS.has(value.effect) ||
    !FOCUS_RESTORATIONS.has(value.focusRestoration)
  ) {
    return undefined
  }
  if (!isStringList(value.auditIds)) return undefined
  if (!isAbsent(value.route) && !ROUTES.has(value.route)) return undefined
  const delivered = isAbsent(value.delivered)
    ? null
    : isRecord(value.delivered) && isNumber(value.delivered.count) && isNumber(value.delivered.of)
      ? { count: value.delivered.count, of: value.delivered.of }
      : undefined
  const hitLabel = isRecord(value.hit) ? optional(value.hit.label, isString) : INVALID
  const hit = isAbsent(value.hit)
    ? null
    : isRecord(value.hit) && isString(value.hit.role) && hitLabel !== INVALID
      ? { role: value.hit.role, label: hitLabel }
      : undefined
  const openedSurfaces = isAbsent(value.openedSurfaces) ? [] : parseList(value.openedSurfaces, parseSurface)
  const nextCall = isAbsent(value.nextCall)
    ? null
    : isRecord(value.nextCall) && isString(value.nextCall.method) && isRecord(value.nextCall.args)
      ? { method: value.nextCall.method, args: value.nextCall.args }
      : undefined
  const note = optional(value.note, isString)
  const warning = optional(value.warning, isString)
  if (delivered === undefined || hit === undefined || openedSurfaces === undefined || nextCall === undefined) {
    return undefined
  }
  if (note === INVALID || warning === INVALID) return undefined
  return {
    disposition,
    delivered,
    effect: value.effect as ActionReport["effect"],
    route: (value.route ?? null) as ActionReport["route"],
    hit,
    focusRestoration: value.focusRestoration as ActionReport["focusRestoration"],
    openedSurfaces,
    nextCall,
    note,
    warning,
    auditIds: value.auditIds,
    timings: null,
    legacy: false,
  }
}

export function parseCapabilities(value: unknown): DesktopCapabilities | undefined {
  if (!isRecord(value) || !isString(value.backend) || !isBoolean(value.capture) || !isBoolean(value.input)) {
    return undefined
  }
  if (!isBoolean(value.ax) || !isStringList(value.deliveryModes) || !isString(value.stopPath)) return undefined
  return value as unknown as DesktopCapabilities
}

export function parseStopPathStatus(value: unknown): StopPathStatus | undefined {
  if (!isRecord(value) || !isBoolean(value.suspended) || !isBoolean(value.globalLive)) return undefined
  if (!isBoolean(value.hostRelayLive) || !isBoolean(value.heartbeatFresh) || !isString(value.stopPath)) return undefined
  return value as unknown as StopPathStatus
}

export function parseAuditEvent(value: unknown): AuditEvent | undefined {
  if (!isRecord(value) || !isString(value.target) || !isString(value.delivery) || !isNumber(value.durationMs)) {
    return undefined
  }
  const action = isString(value.action) ? value.action : UNKNOWN_AUDIT_VALUE
  return { ...value, action } as unknown as AuditEvent
}

const EPOCH_REASONS: ReadonlySet<unknown> = new Set([
  "display",
  "lock",
  "sleep",
  "space",
  "engine_restarted",
  "idle_flush",
])

export function parseEpochChanged(value: unknown): EpochChanged | undefined {
  return isRecord(value) && EPOCH_REASONS.has(value.reason) ? (value as unknown as EpochChanged) : undefined
}

export interface ControlStateResult {
  readonly active: boolean
  readonly reason: string | null
  readonly grantedAt: string | null
}

export function parseControlState(value: unknown): ControlStateResult | undefined {
  if (!isRecord(value) || !isBoolean(value.active)) return undefined
  const reason = optional(value.reason, isString)
  const grantedAt = optional(value.grantedAt, isString)
  if (reason === INVALID || grantedAt === INVALID) return undefined
  return { active: value.active, reason, grantedAt }
}

export function parseAttributes(value: unknown): Readonly<Record<string, string>> | undefined {
  const pairs = parseList(value, (pair) => (isStringList(pair) && pair.length === 2 ? pair : undefined))
  return pairs === undefined ? undefined : Object.fromEntries(pairs.map(([name, text]) => [name, text]))
}
