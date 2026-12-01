/**
 * What a thread is doing (#13403, #13407): `opening` (the local engine lists it but cannot attach yet), `running` (a turn in flight), `idle` (an engine holds it, no turn), `inactive`
 * (its session file exists but no engine holds it: closed, its endpoint dead or degraded, known only from disk, or a row
 * another device's cached listing still names), or `archived` (its session file carries the archived flag, whatever else
 * holds), or `retired` (no engine holds it and it was closed for good: thread_close, a seat takeover or the engine's own
 * retirement, #16053; only an explicit reopen brings it back). A thread has no online state; `online` belongs to devices.
 */
export type ThreadState = "opening" | "running" | "idle" | "held" | "unknown" | "inactive" | "archived" | "retired"

export const THREAD_STATES: readonly ThreadState[] = [
  "opening",
  "running",
  "idle",
  "held",
  "unknown",
  "inactive",
  "archived",
  "retired",
]

/** The engine's finer activity of a held thread (senpi#6688); `state` folds it to running or idle. */
export const THREAD_ACTIVITIES = ["idle", "running", "awaiting_approval", "queued", "errored"] as const
export type ThreadActivity = (typeof THREAD_ACTIVITIES)[number]

/** The model a thread runs, as its engine names it. */
export type ThreadModel = { readonly provider: string; readonly id: string }
