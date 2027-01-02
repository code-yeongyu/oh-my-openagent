import type { OmoValue } from "./contract/failure"

// Plain leaf types for omo-ai/sdk. The root's result reuses this ledger.
type StopGeneration = { readonly pid: number; readonly instanceId: string }
export type DaemonStopAll = {
  readonly endpoints: readonly {
    readonly socket: string | null
    readonly outcome:
      | "requested"
      | "drained"
      | "already_drained"
      | "refused"
      | "timeout"
      | "terminal"
      | "stale"
      | "unproven"
      | "partial"
      | "signalled"
      | "exited"
    readonly stopped?: readonly StopGeneration[]
    readonly exited?: readonly StopGeneration[]
    readonly denied?: readonly StopGeneration[]
    readonly unproven?: readonly StopGeneration[]
    readonly reason?: string
    readonly detail?: string
    readonly probe?: string
    readonly registration?: string
    readonly diagnosis?: string
    readonly inventory?: string
    readonly polls?: number
    readonly summary?: string
  }[]
}

export type DaemonApi = {
  /** Stop verified local hosts. Force interrupts busy generations and cannot be combined with drain. */
  readonly stopAll: (
    input?: { drain?: boolean; wait?: boolean; deadline_ms?: number; force?: boolean },
    options?: { readonly signal?: AbortSignal },
  ) => Promise<OmoValue<DaemonStopAll>>
}
