import type { ModelChainsReport } from "../../../../../../senpi-task/src/model-chains/types"
import type { WarmAnswer } from "../../../../../../senpi-task/src/runners/rpc-host/host-warm-reply"
import type { ModelProfileView } from "../../../model-profile/describe"
import type { JsonObject } from "../../../remote/types"
import type {
  ConfigExplanation,
  ConfigStatus,
  EditResult,
  ModelSwaps,
  PolicyCheck,
  RevertResult,
} from "../../config/types"

// What the daemon, diagnostics and install calls answer as their `value`. A record the engine's host command prints is
// a JSON object here: its own type is exported by the engine in slice E1a. Every other record is the one the `omo` verb
// prints today with --json, or the finding list a prose verb reports as lines.
export type { ConfigExplanation, ConfigStatus, EditResult, ModelSwaps, PolicyCheck, RevertResult, WarmAnswer }

type HostReply = JsonObject & { readonly action: string }

/** A refused or failed warm is reported here and the run still succeeds (design 6.7). */
export type DaemonRun = { readonly ensure: HostReply; readonly warm: WarmAnswer }
export type DaemonEnsure = HostReply
export type DaemonStatus = { readonly endpoints: readonly JsonObject[]; readonly aggregate: JsonObject }
export type DaemonStop = HostReply
export type DaemonStopAll = {
  readonly endpoints: readonly {
    readonly socket: string
    readonly outcome: "requested" | "drained" | "already_drained" | "refused" | "timeout"
    readonly polls?: number
    readonly summary?: string
  }[]
}
export type DaemonHandoff = { readonly endpoints: readonly { readonly socket: string; readonly action: string }[] }
export type DaemonGc = {
  readonly removed: readonly JsonObject[]
  readonly kept: readonly JsonObject[]
  readonly reaped_meta: readonly string[]
  readonly pruned_stores: readonly string[]
}
export type DaemonRollbackPrepare = {
  readonly dry_run: boolean
  readonly stores: readonly JsonObject[]
  readonly coverage: {
    readonly discovered: number
    readonly from_index: number
    readonly from_sidecars: number
    readonly from_store: number
    readonly missing: readonly string[]
    readonly endpoints_without_store_map: readonly string[]
  }
}
export type DaemonShardPath = { readonly path: string }

/** One line of a doctor report as data: its level, the check it belongs to and what it says. */
export type Finding = {
  readonly level: "ok" | "notice" | "warn" | "fail"
  readonly check: string
  readonly message: string
  /** What the check found, as fields (paths, states, codes, counts); the command renders the message only. */
  readonly details?: Readonly<Record<string, unknown>>
}
/** `failed` is the exit rule `omo doctor` applies: only an artifact, engine, launch-spec or computer-use failure. */
export type Diagnostics = { readonly findings: readonly Finding[]; readonly failed: boolean }
/** `omo doctor --models --json`'s view: the spawn resolvers' chains and the main session's lane, in their own types. */
export type ModelChains = ModelChainsReport & {
  readonly configProfile?: string
  readonly modelProfile: ModelProfileView
}
/** One line of the sweep in print order: memory-core's own text verbatim, or a finding about the sweep. */
export type FixEntry = { readonly kind: "sweep_text"; readonly text: string } | ({ readonly kind: "finding" } & Finding)
export type FixReflectionLock = {
  readonly dry_run: boolean
  readonly entries: readonly FixEntry[]
  readonly failed: boolean
}
export type ReapStaleEngines = {
  readonly engines: readonly {
    readonly pid: number
    readonly outcome: "reaped" | "refused" | "not_found"
    readonly reason?: string
  }[]
  /** False when any named pid was refused, decided once in the core: the fact `omo doctor --reap`'s exit 1 carries. */
  readonly complete: boolean
}

export type { SetupInventory, SetupPlan } from "../inputs/host"
export type SetupApplied = { readonly applied: readonly string[]; readonly skipped: readonly string[] }
export type InstallUpdate = { readonly version: string; readonly command: readonly string[]; readonly ran: boolean }
export type InstallVersion = { readonly version: string }
export type SdkRoot = { readonly path: string }
