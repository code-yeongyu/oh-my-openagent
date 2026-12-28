import type { ChildScopedModel } from "../../child-model-scope"
import type { EffectiveModel } from "../pinned-model-equivalence"
import type { ChildParentLink } from "../parent-link"
import type { HostRpcClientFactory, HostProtocolProbe } from "./session-transport"

export interface OpenedHostSession {
  /** Routing handle of this session on this connection - ephemeral, never a durable identity. */
  readonly sessionId: string
  /** The host answered `attached`: this open re-joined a session that was still live. */
  readonly attached: boolean
  readonly instanceId: string
  readonly engineVersion: string
  /** The model the host reported for a FRESH open (the post-start check's read; #9722). */
  readonly reportedModel?: EffectiveModel
  /** The session's durable id from that same read, so the record carries child_session_id from spawn (#10873). */
  readonly durableSessionId?: string
}

/** The turn-delivery seam: the commands a child handle issues on its session. */
export type HostSessionCommand =
  | {
      readonly type: "prompt"
      readonly message: string
      readonly streamingBehavior?: "steer" | "followUp"
      readonly clientMessageId?: string
    }
  | { readonly type: "steer"; readonly message: string; readonly clientMessageId?: string }
  | { readonly type: "followUp"; readonly message: string; readonly clientMessageId?: string }
  | { readonly type: "abort" }
  // Patch the context the attached session publishes (`set_session_context`); `null` deletes a key.
  | { readonly type: "set_session_context"; readonly patch: Readonly<Record<string, string | number | boolean | null>> }
  // The session's model scope under task.allowedProviders (`set_scoped_models`).
  | { readonly type: "set_scoped_models"; readonly models: readonly ChildScopedModel[] }

/** Why a child parked itself instead of reattaching. */
export type HostParkReason =
  "host_incompatible" | "own_host_unreachable" | "store_index_unavailable" | "daemon_unavailable"

/**
 * Why the HOST parked a session it holds: its idle sweep (`idle_evicted`) or a generation handoff that
 * put the session back on disk (`handoff_parked`). A `session_parked` frame maps through
 * `SESSION_PARKED_CAUSE`.
 */
export type HostParkCause = "handoff_parked" | "idle_evicted"

export interface HostSessionParked {
  readonly sessionId: string
  readonly sessionPath: string
  readonly reason: HostParkReason | HostParkCause
}

export interface HostSessionClosed {
  readonly sessionId: string
  readonly reason: string | undefined
}

/**
 * The host swapped the session under its live routing handle (`new_session`, `switch_session`,
 * `fork`): the handle stays, the durable id and the transcript move. The child follows both.
 */
export interface HostSessionReplaced {
  /** The routing handle the host kept live across the swap. */
  readonly sessionId: string
  /** The session's new durable id. */
  readonly durableSessionId: string
  /** The session's new transcript path - the child's identity from now on. */
  readonly sessionFile: string
}

export interface HostSessionClientPorts {
  readonly createClient?: HostRpcClientFactory
  readonly probeProtocolInfo?: HostProtocolProbe
  readonly socketAccepts?: (socketPath: string) => Promise<boolean>
}

export interface HostSessionClientOptions {
  readonly socketPath: string
  /** The agent dir the host was launched in, where it wrote its launch key record (senpi#7568). */
  readonly keyRoot: string
  readonly ports?: HostSessionClientPorts
  // The parent session this child answers dialogs on and follows the approval mode of (#6189 F2d/F2e).
  readonly parent?: ChildParentLink
}
