// Timestamps are kept as the strings the finder has always printed: raw store values, or Python's
// `datetime.isoformat()` of a UTC instant (`2026-06-10T00:00:00+00:00`, `.ffffff` only when non-zero), because
// results are ordered by comparing those strings.
const DAY_MS = 86_400_000

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0")
}

/** Python's `datetime.fromtimestamp(seconds, timezone.utc).isoformat()` from whole seconds plus microseconds. */
function isoFromParts(wholeSeconds: number, micros: number): string {
  const date = new Date(wholeSeconds * 1000)
  const base =
    `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}` +
    `T${pad(date.getUTCHours(), 2)}:${pad(date.getUTCMinutes(), 2)}:${pad(date.getUTCSeconds(), 2)}`
  return `${base}${micros === 0 ? "" : `.${pad(micros, 6)}`}+00:00`
}

export function unixSeconds(value: number | undefined): string | null {
  if (value === undefined) return null
  const whole = Math.floor(value)
  const micros = Math.round((value - whole) * 1_000_000)
  return micros === 1_000_000 ? isoFromParts(whole + 1, 0) : isoFromParts(whole, micros)
}

export function unixMillis(value: number | undefined): string | null {
  if (value === undefined) return null
  const whole = Math.floor(value / 1000)
  return isoFromParts(whole, Math.round((value - whole * 1000) * 1000))
}

export function unixNanos(value: bigint): string {
  const micros = (value + 500n) / 1000n
  return isoFromParts(Number(micros / 1_000_000n), Number(micros % 1_000_000n))
}

/** A stamp with no zone (`2026-06-10 00:00:00`) is local time, as Python's `astimezone` reads a naive datetime. */
export function parseStamp(value: string | null): number | undefined {
  if (value === null) return undefined
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : parsed
}

export type BoundEdge = "start" | "end"

/**
 * A date filter bound in epoch milliseconds: `today`, `yesterday`, `Nd` (N days ago), `YYYY`, `YYYY-MM` or
 * `YYYY-MM-DD`, in UTC. The end edge is exclusive: the start of the next day, month or year. `undefined` means
 * the text is none of those.
 */
export function dateBound(input: string, edge: BoundEdge, nowMs: number): number | undefined {
  const text = input.trim().toLowerCase()
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS
  if (text === "today") return edge === "end" ? today + DAY_MS : today
  if (text === "yesterday") return edge === "end" ? today : today - DAY_MS
  if (/^\d+d$/.test(text)) {
    const start = today - Number(text.slice(0, -1)) * DAY_MS
    return edge === "end" ? start + DAY_MS : start
  }
  const match = /^(\d+)(?:-(\d+))?(?:-(\d+))?$/.exec(text)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = match[2] === undefined ? undefined : Number(match[2])
  const day = match[3] === undefined ? undefined : Number(match[3])
  if (month !== undefined && (month < 1 || month > 12)) return undefined
  if (edge === "start") return Date.UTC(year, (month ?? 1) - 1, day ?? 1)
  if (month === undefined) return Date.UTC(year + 1, 0, 1)
  if (day === undefined) return Date.UTC(year, month, 1)
  return Date.UTC(year, month - 1, day) + DAY_MS
}
