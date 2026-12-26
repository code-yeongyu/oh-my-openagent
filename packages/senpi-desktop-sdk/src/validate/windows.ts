import type { Display, WindowIdentity, WindowSummary } from "../types"
import { bounds, INVALID, isAbsent, isBoolean, isNumber, isRecord, isString, optional } from "./primitives"

export function parseIdentity(value: unknown): WindowIdentity | null | undefined {
  if (isAbsent(value)) return null
  if (!isRecord(value) || !isString(value.windowNumber) || !isNumber(value.pid)) return undefined
  const processStart = optional(value.processStart, isNumber)
  if (processStart === INVALID) return undefined
  return { windowNumber: value.windowNumber, pid: value.pid, processStart }
}

export function parseWindow(value: unknown): WindowSummary | undefined {
  if (!isRecord(value) || !isString(value.id) || !isString(value.app) || !isString(value.title)) return undefined
  const box = bounds(value)
  const pid = optional(value.pid, isNumber)
  const identity = parseIdentity(value.identity)
  if (box === undefined || pid === INVALID || identity === undefined || !isBoolean(value.focused)) return undefined
  return { id: value.id, app: value.app, title: value.title, pid, bounds: box, focused: value.focused, identity }
}

export function parseDisplay(value: unknown): Display | undefined {
  if (!isRecord(value) || !isString(value.id) || !isString(value.name) || !isNumber(value.scale)) return undefined
  const box = bounds(value)
  const { pixelX, pixelY, pixelWidth, pixelHeight } = value
  if (box === undefined || !isBoolean(value.isPrimary)) return undefined
  if (!isNumber(pixelX) || !isNumber(pixelY) || !isNumber(pixelWidth) || !isNumber(pixelHeight)) return undefined
  return {
    id: value.id,
    name: value.name,
    bounds: box,
    scale: value.scale,
    pixelBounds: { x: pixelX, y: pixelY, width: pixelWidth, height: pixelHeight },
    isPrimary: value.isPrimary,
  }
}
