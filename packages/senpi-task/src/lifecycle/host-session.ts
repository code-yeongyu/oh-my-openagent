import { realpathSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import type { HostSessionIdentity, TaskRecord } from "../state"
import { acceptsStopProof, stopOwnerKey } from "../state/run-fence"

/**
 * What the lifecycle needs to know about a child that lives as a SESSION of the shared daemon, and
 * nothing more. A host session has no pid of its own: its liveness is the daemon answering plus the
 * daemon still listing its session path, and it is ended with `close_session`, never with a signal.
 */

export type HostSessionRecord = TaskRecord & {
  readonly runner_kind: "host-session"
  readonly host_session: HostSessionIdentity
}

export function isHostSessionRecord(record: TaskRecord | null | undefined): record is HostSessionRecord {
  return record != null && record.runner_kind === "host-session" && record.host_session !== undefined
}

/** The resume path of a daemon-hosted child is its RECORDED session path, never a disk scan. */
export function hostSessionResumePath(record: TaskRecord | null | undefined): string | undefined {
  return isHostSessionRecord(record) ? record.host_session.session_path : undefined
}

/**
 * `unknown`: the daemon answers but could not list its sessions, so whether this one still runs is
 * unknown. A caller that would otherwise END a child on a "gone" answer must wait instead (omo#9450).
 */
export type HostSessionLiveness = "live" | "gone" | "unknown"

export type HostSessionLivenessReport = {
  readonly liveness: HostSessionLiveness
  /** The daemon instanceId that answered the session listing on that same connection (#17632). */
  readonly servingInstanceId?: string
}

export type HostSessionProbe = {
  daemonAlive(hostSession: HostSessionIdentity): Promise<boolean>
  /** True only for a session the daemon listed; a failed listing reads false. */
  sessionLive(hostSession: HostSessionIdentity): Promise<boolean>
  sessionLiveness(hostSession: Pick<HostSessionIdentity, "socket" | "session_path">): Promise<HostSessionLiveness>
  sessionLivenessWithHost?(hostSession: HostSessionIdentity): Promise<HostSessionLivenessReport>
  /** Refresh one recorded endpoint, or all snapshots when starting a reconcile/TTL pass. */
  refresh(socket?: string): void
}

/**
 * How revival reaches a RECORDED endpoint beyond probing it. `isOwn` names the endpoint this session
 * runs behind (never ensured from inside); `ensure` re-ensures any other recorded socket, and only
 * that socket; `notice` surfaces why a record stays parked. A lifecycle with no task host passes
 * `NO_HOST_ENDPOINT`: probe only, never an ensure.
 */
export type HostEndpointPort = {
  readonly isOwn: (socket: string) => boolean
  readonly ensure: (socket: string) => Promise<"ensured" | "incompatible" | "unreachable">
  readonly notice: (reason: "host_incompatible" | "own_host_unreachable", socket: string) => void
}

/** The explicit "this lifecycle has no task host" answer: a silent recorded endpoint stays `host_unreachable`. */
export const NO_HOST_ENDPOINT: HostEndpointPort = {
  isOwn: () => false,
  ensure: () => Promise.resolve("unreachable"),
  notice: () => undefined,
}

export type HostSessionProbePorts = {
  readonly daemonReachable: (socket: string) => Promise<boolean>
  /** `list_sessions { include_workers: true }`, answered once per pass and matched by session path. */
  readonly liveSessionPaths: (socket: string) => Promise<readonly string[]>
  /** Optional same-connection listing carrying the answering daemon's instanceId (#17632). */
  readonly liveSessionListing?: (
    socket: string,
  ) => Promise<{ readonly paths: readonly string[]; readonly instanceId?: string }>
}

type HostSnapshot = {
  readonly daemonAlive: boolean
  readonly listed: boolean
  readonly livePaths: ReadonlySet<string>
  readonly servingInstanceId?: string
}

/**
 * ONE `probeHost` + ONE `list_sessions` per socket per pass - never per record. Every record in a
 * reconcile/TTL pass shares the in-flight snapshot; `refresh()` is what starts the next pass. A
 * daemon that does not answer reads as "nothing is live": the lifecycle then reopens from JSONL instead
 * of attaching, and closes nothing. A daemon that answers but cannot list is `unknown` to
 * `sessionLiveness`, so a pending cancel waits instead of finishing over a running session.
 */
export function createHostSessionProbe(ports: HostSessionProbePorts): HostSessionProbe {
  const passes = new Map<string, Promise<HostSnapshot>>()
  const snapshot = (socket: string): Promise<HostSnapshot> => {
    const cached = passes.get(socket)
    if (cached !== undefined) return cached
    const list =
      ports.liveSessionListing !== undefined
        ? ports.liveSessionListing(socket).then(
            ({ paths, instanceId }) => ({ listed: true, paths, instanceId }),
            () => ({ listed: false, paths: [] as readonly string[], instanceId: undefined }),
          )
        : ports.liveSessionPaths(socket).then(
            (paths) => ({ listed: true, paths, instanceId: undefined }),
            () => ({ listed: false, paths: [] as readonly string[], instanceId: undefined }),
          )
    const taken = Promise.all([ports.daemonReachable(socket).catch(() => false), list]).then(
      ([daemonAlive, listing]) => ({
        daemonAlive,
        listed: listing.listed,
        livePaths: new Set(listing.paths.map(canonicalSessionPath)),
        ...(listing.instanceId === undefined ? {} : { servingInstanceId: listing.instanceId }),
      }),
    )
    passes.set(socket, taken)
    return taken
  }
  const report = async (
    hostSession: Pick<HostSessionIdentity, "socket" | "session_path">,
  ): Promise<HostSessionLivenessReport> => {
    const taken = await snapshot(hostSession.socket)
    const liveness: HostSessionLiveness = !taken.listed
      ? taken.daemonAlive
        ? "unknown"
        : "gone"
      : taken.livePaths.has(canonicalSessionPath(hostSession.session_path))
        ? "live"
        : "gone"
    return {
      liveness,
      ...(taken.servingInstanceId === undefined ? {} : { servingInstanceId: taken.servingInstanceId }),
    }
  }
  return {
    daemonAlive: async (hostSession) => (await snapshot(hostSession.socket)).daemonAlive,
    sessionLive: async (hostSession) =>
      (await snapshot(hostSession.socket)).livePaths.has(canonicalSessionPath(hostSession.session_path)),
    sessionLiveness: async (hostSession) => (await report(hostSession)).liveness,
    sessionLivenessWithHost: report,
    refresh: (socket) => {
      if (socket === undefined) passes.clear()
      else passes.delete(socket)
    },
  }
}

// The daemon lists a session by its canonical path while the record keeps the path omo asked for, so
// a project reached through a symlink (/tmp on macOS, a linked workspace) would never match (#8932).
function canonicalSessionPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path))
    } catch {
      return path
    }
  }
}

export type HostSessionCloseRequest = {
  /** Recheck after every await: a shutdown or a new claim revokes this writer. */
  readonly canSend?: () => boolean
  readonly hostSession: HostSessionIdentity
  readonly cwd?: string
}

/** THE single close writer's seam (`runners/rpc-host/close.ts`): abort + close_session, no signal. */
export type HostSessionCloser = (request: HostSessionCloseRequest) => Promise<void>

/**
 * Read-only view of the endpoint's daemon state a cancel needs once the serving generation does not list a
 * child: whether the generation the record names still exists, and whether a drain parked the session for
 * its successor. An unreadable answer is `true`, the conservative one: it never proves an end.
 */
export type HostGenerationView = {
  generationPresent(hostSession: HostSessionIdentity): Promise<boolean>
  parkedEntryPresent(hostSession: HostSessionIdentity): Promise<boolean>
}

/** How a daemon-hosted child's end was confirmed; `not_listed` is the reading of a lifecycle with no generation view. */
export type HostSessionEndVia = "close_session" | "generation_exited" | "not_listed"

export type HostSessionEnd =
  | { readonly kind: "ended"; readonly via: HostSessionEndVia }
  | { readonly kind: "pending"; readonly settled: Promise<boolean> }
  | { readonly kind: "not_ended"; readonly reason: string }

export function ownsPendingStop(record: TaskRecord, fresh: TaskRecord | null): boolean {
  return fresh !== null && acceptsStopProof(fresh, stopOwnerKey(record))
}

export const CANCEL_UNCONFIRMED_BOUND_MS = 180_000

/** What a cancel driver reports back to its steering owner: confirmed end, 180s unconfirmed transition, and stop settlement. */
export type HostSessionCancelSink = {
  active(): boolean
  ended(): Promise<void>
  readonly remainingUnconfirmedMs?: number
  onUnconfirmed?(reason: string): void
  settle(): void
  /** Optional in-flight handle close confirmation raced alongside every retry wait and pass (#17468). */
  readonly pendingConfirm?: Promise<boolean>
}

/** Control handle for an active background cancel retry driver (#17620). */
export type HostSessionCancelDriver = {
  retryNow(): Promise<HostSessionEnd>
}

export type HostSessionCancelPort = {
  /** Capture the parent generation once, before either an attached stop or an end pass can await. */
  capture(parentSessionId: string): () => boolean
  end(record: TaskRecord, active?: () => boolean): Promise<HostSessionEnd>
  drive(record: TaskRecord, sink: HostSessionCancelSink): HostSessionCancelDriver
  /** Arm an independent 180s unconfirmed deadline timer from cancel-request time (#17620). */
  armUnconfirmedBound?(ms: number, onExpire: () => void): () => void
}

/**
 * The two bounded waits the daemon path owns. Draining: an old generation still holds the session
 * path after a handoff, so revival retries instead of losing the child. Daemon loss: the host died,
 * so the child parks and the reconcile is retried on a fixed backoff before giving up.
 */
export type HostSessionRetryPolicy = {
  readonly maxDrainAttempts: number
  readonly defaultRetryAfterMs: number
  readonly daemonLossBackoffMs: readonly number[]
  /** Background retries of a reconcile that deferred a daemon-hosted child; spans a handoff drain. */
  readonly deferredRetryBackoffMs: readonly number[]
  readonly wait: (ms: number) => Promise<void>
  /** Optional injectable timer for the independent 180s cancel-unconfirmed deadline (#17620). */
  readonly scheduleUnconfirmedBound?: (ms: number, onExpire: () => void) => () => void
}

export const DEFAULT_HOST_SESSION_RETRY_POLICY: HostSessionRetryPolicy = {
  maxDrainAttempts: 10,
  defaultRetryAfterMs: 2_000,
  daemonLossBackoffMs: [1_000, 4_000, 16_000],
  deferredRetryBackoffMs: [5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000, 300_000, 300_000],
  wait: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms).unref?.()
    }),
}

/**
 * `session_path_in_use` from a generation that is still draining. Duck-typed on the engine's wire
 * contract (name + code) so the manager never has to import the runner's error class, and unwrapped
 * from a `RunnerError` cause because that is how the runner surfaces an open failure.
 */
export function readHostDrainingHold(error: unknown): { readonly retryAfterMs?: number } | undefined {
  for (const candidate of [error, (error as { failure?: { cause?: unknown } } | null)?.failure?.cause]) {
    if (!(candidate instanceof Error) || candidate.name !== "SessionHeldElsewhereError") continue
    const retryAfterMs = (candidate as unknown as { retryAfterMs?: unknown }).retryAfterMs
    return typeof retryAfterMs === "number" ? { retryAfterMs } : {}
  }
  return undefined
}
