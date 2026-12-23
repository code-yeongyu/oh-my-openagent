import { readEngineState } from "../wake/engine-state"

/**
 * What keeps a thread in use (#15901): work an unload would lose. A turn in flight, a compaction, messages queued in the
 * engine (its own memory, not the gateway's), or background jobs and children its last turn left running.
 */
export type ThreadInUse = "turn" | "compacting" | "queued_messages" | "background_work"

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The work an engine's `get_state` reply reports, or the turn its listing reports running; undefined when idle. */
export function inUseOf(state: unknown, listedRunning: boolean): ThreadInUse | undefined {
  const data = isRecord(state) ? state : {}
  if (data["isCompacting"] === true) return "compacting"
  const lifecycle = isRecord(data["lifecycle"]) ? data["lifecycle"] : {}
  if (listedRunning || data["isStreaming"] === true || lifecycle["state"] === "running") return "turn"
  const pending = data["pendingMessageCount"]
  if (typeof pending === "number" && pending > 0) return "queued_messages"
  return readEngineState(data).working ? "background_work" : undefined
}
