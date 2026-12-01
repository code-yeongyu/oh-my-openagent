import type { RemoteAttach } from "@oh-my-opencode/device-service-core/device-service"

import type { UnexpectedPort } from "../../omo-sdk/unexpected-port"
import type { AddressBookHost, DiskSession } from "../address-book"
import type { ThreadActivity } from "../contracts/state"
import type { InterruptRequest } from "../control/interrupt"
import type { ThreadControl } from "../endpoint-controls"
import type { EndpointKind } from "../endpoint-registry"
import type {
  GatewayEndpointPort,
  GatewayWakeReply,
  ReleaseSessionReply,
  ReleaseSessionRequest,
} from "../gateway/adapter"
import type { ProvenanceRuntime } from "../gateway/provenance-resolver"
import type * as ResumeControl from "../control/resume"
import type { SameDeviceWake } from "../gateway/same-device-wake"
import type { HolderRetirement } from "../remote/holder-retire"
import type { GatewayStore } from "../gateway/store"
import type { ThreadTranscriptEntry } from "../reader"
import type { RemoteThreadSurface } from "../remote/ports"
import type { SessionWatchHandlers, SessionWatchOutcome } from "../control/wait-settled"

/** A session on this device to attach: its routing and durable ids, and the endpoint that lists it (the operator's when absent). */
export type ThreadAttachTarget = {
  readonly device: string
  readonly sessionId: string
  readonly durableId: string
  readonly socket?: string
}

export type ThreadHostSession = {
  readonly row_evidence?: import("./row-liveness").RowLiveness | undefined
  readonly sessionId: string
  readonly durableSessionId?: string
  readonly sessionPath?: string
  readonly cwd: string
  readonly name?: string | null
  readonly status?: "opening" | "open" | "closing" | "closed"
  /** senpi session kind (`interactive` | `worker`). */
  readonly kind?: string
  /** The session file's archived flag; an engine from before `set_session_archived` lists none (not archived). */
  readonly archived?: boolean
  /**
   * What the session is doing (senpi#6688): `running` while a turn is in flight, `queued` with steering or follow-up
   * waiting, `awaiting_approval` on a pending question, `errored` after a turn failed. An older engine lists only
   * `running` | `idle`, or none (idle).
   */
  readonly activity?: ThreadActivity
  /** With `errored`: the failed turn's category (`auth`, `rate_limit`, `quota`, `network`, ...). */
  readonly error_code?: string
  /** The current or most recent turn's id, as the prompt response names it. */
  readonly turn_id?: string
  /**
   * senpi#7025: while a running session sleeps between provider retries,
   * `{kind: "rate_limit" | "retry", attempt, maxAttempts, delayMs, until, error?}`; an older engine lists none.
   */
  readonly waiting?: unknown
  /** The session's current model; absent while unknown or on an older engine. */
  readonly model?: { readonly provider: string; readonly id: string }
  readonly createdAt?: string
  readonly updatedAt?: string
  /** A terminal control endpoint reports its timestamps snake-cased. */
  readonly created_at?: string | null
  readonly updated_at?: string | null
  /** What serves the endpoint that listed the session. */
  readonly endpoint_kind?: EndpointKind
  /** The controls that endpoint accepts (`endpoint-controls.ts`). */
  readonly controls?: readonly ThreadControl[]
  /** The version of the engine that endpoint runs, as its get_protocol_info names it (#14278). */
  readonly engine_version?: string
  /**
   * The endpoint that listed this session. Routing ids are per-host counters (`rpc-1` on every
   * host), so a session is only addressable as the pair (socket, sessionId); absent for a host
   * that reaches exactly one endpoint.
   */
  readonly socket?: string
}

/** The per-session half of the host surface, bound to the ONE endpoint that holds the session. */
export type ThreadSessionPort = Pick<
  ThreadHost,
  | "getMessages"
  | "getEntries"
  | "getState"
  | "resumeGuarded"
  | "prompt"
  | "interrupt"
  | "setSessionName"
  | "setSessionArchived"
  | "setModel"
  | "getAvailableModels"
  | "setThinkingLevel"
  | "getAvailableThinkingLevels"
  | "wake"
  | "releaseSession"
  | "closeSession"
  | "unloadSession"
  | "watchSession"
>

/**
 * One call's view of every endpoint: the live sessions (each tagged with its `socket`), one
 * address-book host per endpoint (a dead endpoint carries its `error`), and the durable sessions a
 * dead endpoint last held, read from their JSONL with `source_host` set to that endpoint.
 */
export type ThreadHostView = {
  readonly sessions: readonly ThreadHostSession[]
  readonly hosts: readonly AddressBookHost[]
  readonly disk: readonly DiskSession[]
}

export type ThreadHostViewRequest = {
  /**
   * Answer the view even when no endpoint answered, instead of raising that failure: for a send,
   * nothing live is the offline case (`queued_offline`), not an error.
   */
  readonly offline?: boolean
}

/** The already-running senpi multi-session host, expressed as its public command surface. */
export type ThreadHost = {
  readonly socket: string
  readonly listSessions: () => Promise<readonly ThreadHostSession[]>
  /** The host's own `get_protocol_info` capabilities (an observing read); absent on a host port that cannot read them. */
  readonly capabilities?: () => Promise<readonly string[]>
  /** `permissionPreset` is the approval mode the new session starts in (its creator's, #12884); absent, the host's default applies. */
  readonly openSession: (params: {
    readonly cwd?: string
    readonly sessionPath?: string
    readonly name?: string
    readonly forkFrom?: string
    readonly initialSkills?: readonly string[]
    readonly refuseApprovals?: boolean
    readonly openedBy?: { readonly thread: string; readonly device: string }
    readonly metadata?: unknown
    readonly jsonSchema?: Readonly<Record<string, unknown>>
    readonly permissionPreset?: string
    /** The engine's launch profile: the model (`provider` + `modelId`) and thinking level the new session starts on. */
    readonly provider?: string
    readonly modelId?: string
    readonly thinkingLevel?: string
    /** The id a NEW session is created under (host capability `durable_session_id`; ignored on resume, #14060). */
    readonly durableSessionId?: string
    /** An explicit reopen of a session its engine retired (senpi#7581). */
    readonly reopenRetired?: true
  }) => Promise<ThreadHostSession>
  readonly getMessages: (sessionId: string) => Promise<readonly ThreadTranscriptEntry[]>
  /**
   * One `get_entries` page of the session's entries (`tail`, `before`, `since`, `maxBytes`), the reply's data as the
   * engine answers it; a refusal throws as every request does. Absent on a host port that cannot send it: reads there take
   * `getMessages`, whose messages carry no id.
   */
  readonly getEntries?: (sessionId: string, page: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>
  readonly getState: (
    sessionId: string,
    durable_session_id?: string,
  ) => Promise<{
    readonly isStreaming?: boolean
    readonly activeTurnId?: string
    readonly model?: unknown
    readonly thinkingLevel?: unknown
    /** The approval mode the session runs in (senpi `permissionModeOf`); thread_read reports it as the preset in use. */
    readonly permissionPreset?: unknown
  }>
  readonly resumeGuarded?: (
    routing: string,
    durable: string,
    stop?: AbortSignal,
  ) => Promise<import("../control/resume").ResumeAnswer>
  readonly prompt: (
    sessionId: string,
    message: string,
    options?: { readonly streamingBehavior?: "steer" | "followUp" },
    durable_session_id?: string,
  ) => Promise<{ readonly turnId?: string }>
  /** The engine's `interrupt` record with `request`'s fields (`control/interrupt.ts`); answers the engine's reply data. */
  readonly interrupt: (
    sessionId: string,
    request: InterruptRequest,
    durable_session_id?: string,
  ) => Promise<Readonly<Record<string, unknown>>>
  readonly setSessionName: (sessionId: string, name: string, durable_session_id?: string) => Promise<void>
  /** senpi `set_session_archived`: writes the flag into the session file. Absent on a port that cannot send it. */
  readonly setSessionArchived?: (sessionId: string, archived: boolean, durable_session_id?: string) => Promise<void>
  /**
   * This device's engine retires a session nothing runs, by its durable id (senpi \`retire_session\`, omo#15268), so its
   * own handover and restart restores skip it. Absent on a host port that cannot reach the engine.
   */
  readonly retireSession?: (durableId: string) => Promise<HolderRetirement>
  /**
   * Attaches to one session on this device at the endpoint that lists it (`attach_session`, then `get_snapshot`): the
   * attach the remote module's follow and attach run on for a session here (#14931). Absent on a host port that cannot
   * reach the engine.
   */
  readonly attachSession?: (target: ThreadAttachTarget) => Promise<RemoteAttach>
  /** `effectId`: the engine's effect ledger replays a repeat under it instead of switching again (#14939). */
  readonly setModel: (
    sessionId: string,
    provider: string,
    modelId: string,
    durable_session_id?: string,
    effectId?: string,
  ) => Promise<{ provider: string; id: string; name?: string }>
  readonly getAvailableModels: (
    sessionId: string,
  ) => Promise<readonly { provider: string; id: string; name?: string }[]>
  readonly setThinkingLevel: (
    sessionId: string,
    level: string,
    scope?: "session" | "turn",
    durable_session_id?: string,
  ) => Promise<void>
  readonly getAvailableThinkingLevels: (sessionId: string) => Promise<readonly string[]>
  /** Runs the session's registered inbox drain once (`wake`); every endpoint kind answers it. */
  readonly wake?: (
    sessionId: string,
    deliveryIds: readonly string[],
    durable_session_id?: string,
  ) => Promise<GatewayWakeReply>
  /** Hands a quiet host session to another runtime (`release_session`); hosts only. */
  readonly releaseSession?: (
    sessionId: string,
    request: ReleaseSessionRequest,
    durable_session_id?: string,
  ) => Promise<ReleaseSessionReply>
  /**
   * Follows one session's status and run records on the endpoint's observing `subscribe_sessions` stream (never an
   * attachment), until the watch is stopped or the session closes; `thread_read`'s `wait_ms` waits on it.
   */
  readonly watchSession?: (
    sessionId: string,
    handlers: SessionWatchHandlers,
    durable_session_id?: string,
  ) => Promise<SessionWatchOutcome>
  /** Ends one session on its host for every client that holds it; hosts only, a terminal keeps its own session. */
  readonly closeSession?: (
    sessionId: string,
    durable_session_id?: string,
    options?: ThreadCloseOptions,
  ) => Promise<ThreadCloseAnswer>
  /** senpi `unload_session` (`close-ladder.ts` `unloadOver`): the session leaves its host and stays resumable; hosts only. */
  readonly unloadSession?: (
    sessionId: string,
    durable_session_id?: string,
    options?: ThreadUnloadOptions,
  ) => Promise<ThreadUnloadAnswer>
  /** Every endpoint at once; absent on a single-endpoint host, whose `listSessions` is the view. */
  readonly listView?: (request?: ThreadHostViewRequest) => Promise<ThreadHostView>
  /** Fresh identity validation on exactly one published endpoint, without enumeration. */
  readonly listTarget?: (
    durableId: string,
    endpoint: { readonly socket: string; readonly kind: EndpointKind },
  ) => Promise<ThreadHostView>
  /** The per-session methods on the endpoint a listed session's `socket` names. */
  readonly endpoint?: (socket: string) => ThreadSessionPort
  /** The session gateway's sender port over the same endpoints (`wake`, `release_session`, `extension_ui_response`). */
  readonly gateway?: GatewayEndpointPort
}

export type ThreadToolSurfaceOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Where an unexpected exception goes (security ruling B8): the engine's local log; never into a tool answer. */
  readonly onUnexpected?: UnexpectedPort
  /** Reads the sender's `provenance.workspaces` table; absent, only the sender's environment and git classify it. */
  readonly loadProvenanceWorkspaces?: ProvenanceRuntime["loadWorkspaces"]
  /** Receives a degraded-classification diagnostic; the send goes on either way. */
  readonly onProvenanceWarning?: ProvenanceRuntime["onWarning"]
  readonly host: ThreadHost
  /**
   * Loads the guarded resume control (contract row 30). The extension passes the thread client sidecar's copy, so the
   * tools never name the sidecar and the resume core ships once; absent, a resume is refused unsupported.
   */
  readonly loadResume?: () => Promise<typeof ResumeControl.resumeAddress>
  readonly callerSessionId: () => string
  readonly callerWorkspaceRoot: () => string
  readonly stateDirectory: string
  readonly diskSessions?: () => readonly DiskSession[]
  /**
   * Where the engine writes session files (`<agentDir>/sessions`). A send whose target no endpoint
   * lists is resolved from them (`findDiskSessions`), so a session is addressable by id or name
   * whether or not this process ever saw it alive.
   */
  readonly sessionsDirectory?: () => string
  readonly ensureHost?: () => Promise<void>
  /** A same-device send to a session that is not running becomes a wake (#13037 5.3); absent, it is queued offline. */
  readonly sameDeviceWake?: SameDeviceWake
  /**
   * The gateway store: the tools' idempotency receipts. The component passes
   * the one store it shares with the session's control endpoint; the SDK passes the one it opened
   * under the agent dir. There is no fallback: a second store opened elsewhere would be a separate
   * database.
   */
  readonly store: GatewayStore
  /** The caller's current turn, recorded on each delivery as provenance; absent outside a turn. */
  readonly callerTurnId?: () => string | undefined
  /** The caller session's current name, shown to a receiver as "Sent by another agent · <name>"; absent when it has none. */
  readonly callerName?: () => string | undefined
  /**
   * The newest delivery whose message the caller's current run has consumed (`component.ts`
   * `RunContext.cause`), when one has: a send continues that causal root and its hop
   * count, and a send with none starts a new root. A delivery still queued behind the run is not it.
   */
  readonly callerCause?: () => string | undefined
  /** The highest chain hop an input of the caller's current run arrived with from another device; a send continues it (K8). */
  readonly callerChainHop?: () => number
  /** The agent sessions whose deliveries the caller's current run took in: a `thread_send` back to one asks for no permission (#12886). */
  readonly callerReplyTargets?: () => readonly string[]
  /** The senders of the deliveries the current run consumed, as each delivery stated them (decision 0027 section 6): a reply
   * to one of them, by durable id or by the stated name, is approved from that evidence alone and must resolve to it, on
   * `device`: the device the delivery came from, parsed from its id (absent = this device; amendment A4.3.1 of #13037). */
  readonly callerReplySenders?: () => readonly {
    readonly session_id: string
    readonly name?: string
    readonly device?: string
  }[]
  readonly now?: () => number
  /**
   * How long a create waits for its first prompt to start on this device (`control/prompt-start.ts`); absent,
   * FIRST_PROMPT_START_WAIT_MS, cut to the call's budget. A test seam: a test with no drain sets it short.
   */
  readonly firstPromptWaitMs?: number
  /** Sessions on the account's other devices and the account-wide alias (O8, A3); absent, the tools reach only this device. */
  readonly remote?: RemoteThreadSurface
}

/** Placeholder the component supplies when the host passes no per-call caller identity. */
export const UNKNOWN_CALLER = "unknown-caller"

/** How a close ended: the session ended, no live session held it any more, or another client still holds it. */
export type ThreadCloseOutcome = "closed" | "not_live" | "held_elsewhere"

/**
 * `force`: close even when the session has messages it has not read; they are dropped and listed (omo#14234).
 * `graceful` (omo#14313): let the running turn end instead, within `wait_ms`, handing unread messages back to their
 * senders; the engine stops the session's monitors, loops and goal cleanly, so a reopen comes back unheld.
 */
export type ThreadCloseOptions = {
  readonly force?: boolean
  readonly graceful?: boolean
  readonly wait_ms?: number
  /**
   * #14648: `false` ends the session without recording a close on request (no `effectId`), so the wake sweep does not
   * settle what was queued for it before: a create rolling back a session it opened, never a close a caller asked for.
   */
  readonly record?: false
}

/** What a graceful close waited for and stopped (senpi `unload_session { graceful }` `graceful` and `dropped`). */
export type ThreadCloseGraceful = {
  readonly turn: number
  readonly waited_ms: number
  readonly stopped_wake_sources: readonly string[]
  readonly returned_user_messages: readonly string[]
}

/** A close's outcome and the deliveries the engine handed back unwritten (empty when none). */
export type ThreadCloseAnswer = {
  readonly outcome: ThreadCloseOutcome
  readonly dropped_deliveries: readonly string[]
  readonly graceful?: ThreadCloseGraceful
}

/**
 * The SDK's `threads.unload` (senpi `unload_session`): `interrupt` stops the running turn first, `force` unloads past
 * other clients and published extension work, `clear_queue` drops the queued input instead of keeping it for the
 * reopen, `children: "detach"` leaves the session's child tasks running (the engine refuses otherwise).
 */
export type ThreadUnloadOptions = {
  readonly interrupt?: boolean
  readonly force?: boolean
  readonly clear_queue?: boolean
  readonly children?: "refuse" | "detach"
}

/**
 * An unload's outcome (`not_live`: the session was already closing) and what it dropped: the deliveries handed back
 * unwritten and the user messages taken out of its queue (senpi `dropped.deliveries`, `dropped.user_messages`).
 */
export type ThreadUnloadAnswer = {
  readonly outcome: "unloaded" | "not_live"
  readonly dropped_deliveries: readonly string[]
  readonly dropped_user_messages: readonly string[]
}
