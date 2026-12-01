// The nudge wiring's session history: the durable accepted-turns record and when the session began.

export const ACCEPTED_TURNS_ENTRY_TYPE = "omo-memory:accepted-turns"

export interface AcceptedTurnsRecord {
  readonly version: 1
  readonly sessionId: string
  readonly priorUserTurns: number
  readonly sessionBaselineTurns: number
}

interface NudgeHistory {
  earliest: number | undefined
  readonly accepted: Map<string, AcceptedTurnsRecord>
}

// Module-level, so the engine memoizes the fold per session: a session_start reads the history once per load instead
// of re-parsing the whole transcript on every start of a reopened session (#15434).
const nudgeHistory = {
  initial: (): NudgeHistory => ({ earliest: undefined, accepted: new Map() }),
  add: (state: NudgeHistory, entry: unknown): NudgeHistory => {
    if (!isRecord(entry)) return state
    const time = timeOf(entry.timestamp)
    if (time !== undefined && (state.earliest === undefined || time < state.earliest)) state.earliest = time
    if (entry.type === "custom" && entry.customType === ACCEPTED_TURNS_ENTRY_TYPE && isAcceptedTurnsRecord(entry.data))
      state.accepted.set(entry.data.sessionId, entry.data)
    return state
  },
}

export async function readNudgeHistory(eventCtx: unknown): Promise<{ id: string; history: NudgeHistory } | undefined> {
  if (!isRecord(eventCtx) || !isRecord(eventCtx.sessionManager)) return undefined
  const manager = eventCtx.sessionManager
  const id = readSessionId(eventCtx)
  if (id === undefined) return undefined
  const reduceHistory = manager.reduceHistory
  if (typeof reduceHistory === "function") {
    const history: unknown = await Reflect.apply(reduceHistory, manager, [nudgeHistory])
    return isNudgeHistory(history) ? { id, history } : undefined
  }
  // A host without the fold: its whole history is the only place the records are kept.
  const session = await readSession(eventCtx)
  return session === undefined
    ? undefined
    : { id, history: session.entries.reduce(nudgeHistory.add, nudgeHistory.initial()) }
}

function isNudgeHistory(value: unknown): value is NudgeHistory {
  return isRecord(value) && Reflect.get(value, "accepted") instanceof Map
}

function timeOf(stamp: unknown): number | undefined {
  const time = typeof stamp === "string" ? Date.parse(stamp) : typeof stamp === "number" ? stamp : Number.NaN
  return Number.isFinite(time) ? time : undefined
}

export function isAcceptedTurnsRecord(value: unknown): value is AcceptedTurnsRecord {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.sessionId === "string" &&
    isTurn(value.priorUserTurns) &&
    isTurn(value.sessionBaselineTurns) &&
    value.sessionBaselineTurns <= value.priorUserTurns
  )
}

export async function readSession(eventCtx: unknown): Promise<{ id: string; entries: readonly unknown[] } | undefined> {
  if (!isRecord(eventCtx) || !isRecord(eventCtx.sessionManager)) return undefined
  const manager = eventCtx.sessionManager
  const getSessionId = manager.getSessionId
  const getEntries = manager.getEntries
  if (typeof getSessionId !== "function" || typeof getEntries !== "function") return undefined
  const id = Reflect.apply(getSessionId, manager, [])
  const entries: unknown = await Reflect.apply(getEntries, manager, [])
  return typeof id === "string" && id.length > 0 && Array.isArray(entries) ? { id, entries } : undefined
}

/** When the session began: the earlier of its header and its oldest entry. Undefined when neither carries a time. */
export function sessionStartedAt(eventCtx: unknown, earliestEntry: number | undefined): Date | undefined {
  const manager = isRecord(eventCtx) && isRecord(eventCtx.sessionManager) ? eventCtx.sessionManager : undefined
  const getHeader = manager?.getHeader
  const header = typeof getHeader === "function" ? Reflect.apply(getHeader, manager, []) : undefined
  const fromHeader = isRecord(header) ? timeOf(header.timestamp) : undefined
  const earliest =
    fromHeader === undefined
      ? earliestEntry
      : earliestEntry === undefined
        ? fromHeader
        : Math.min(fromHeader, earliestEntry)
  return earliest === undefined ? undefined : new Date(earliest)
}

export function readSessionId(eventCtx: unknown): string | undefined {
  if (!isRecord(eventCtx) || !isRecord(eventCtx.sessionManager)) return undefined
  const manager = eventCtx.sessionManager
  const getter = manager.getSessionId
  if (typeof getter !== "function") return undefined
  const value = Reflect.apply(getter, manager, [])
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function isTurn(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
