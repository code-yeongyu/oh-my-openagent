import type { ListingCause } from "@oh-my-opencode/thread-address-core"
import type { ThreadErrorCode, ThreadToolFailure } from "../errors"
import type { ReceiptOutcome } from "../gateway/types"
import type { ThreadWorktree } from "../worktree/worktree-types"
import type { ThreadActivity, ThreadModel, ThreadState } from "./state"

export { THREAD_ACTIVITIES, THREAD_STATES, type ThreadActivity, type ThreadModel, type ThreadState } from "./state"

// Discriminated result unions. The error branch is shared data, never an exception: a caller
// that sent a malformed payload receives { kind: "error", error: { code: "invalid_arguments" } }.

export type ThreadDataError = { readonly kind: "error"; readonly error: ThreadToolFailure }

/** Deprecated beside `state`, kept for one release: `resumable` when no engine holds the thread, else `live`. */
export type ThreadStatus = "live" | "resumable"

/**
 * A thread as the address book and the controls hold it, never as a tool answers it: `thread_id` is its durable id and
 * `endpoint` names the socket and routing id that reach it. Tool results carry `ThreadResultSummary` instead.
 */
export type ThreadSummary = {
  readonly thread_id: string
  readonly name: string
  readonly status: ThreadStatus
  readonly cwd: string
  readonly created_at: string
  readonly updated_at: string | null
  /** Present only on a thread listed from disk because its endpoint stopped answering. */
  readonly error_note?: string
  /** The endpoint serving the thread: a host (`rpc_host`, with the session's routing id) or a terminal (`tui`). */
  readonly endpoint?: {
    readonly kind: "rpc_host" | "tui"
    readonly socket: string
    readonly routing_id: string | null
    readonly durable_session_id: string
  } | null
  readonly surface?: "tui" | "desktop" | "child" | "daemon" | null
  /**
   * What a caller can do to this thread through its endpoint; an older terminal accepts only send, read and rename. A
   * terminal lists `close` once it closes gracefully, the only way it closes (omo#15148).
   */
  readonly controls?: readonly ("send" | "read" | "rename" | "set_model" | "set_reasoning" | "interrupt" | "close")[]
  /** `thread_create` only: the initial skills attached to the new thread (`initial-skills.ts`). */
  readonly skills?: readonly string[]
  /** The account device that holds the thread, when it is not this device's (A3: resolved from the account's session list). */
  readonly device?: string
  /** The thread's account-wide alias, usable instead of its id in every thread tool. */
  readonly alias?: string
}

/**
 * A thread as a tool result names it (#14044 step 4a). `thread` is the exact string every thread tool takes back as its
 * `thread` input (today the durable id); no other field names the session, and no endpoint internal (socket, session
 * file, routing id) is shown. `machine` is the display name of the device that holds it, when known. `link` is
 * `[title](omo-thread://v1/<thread>)` (`thread-link.ts`), pasted when telling the user about the thread.
 * A result stored by an earlier build and replayed for the same idempotency key (30-day receipt retention) is answered
 * in this shape too: `currentResult` (`tools/thread-row.ts`) maps its `thread_id` or nested `thread`, rows, candidates
 * and endpoint kind, and rebuilds a missing `link`.
 */
/**
 * A running thread asleep between provider retries (senpi#7025): `reason` is the engine's (`rate_limit` after a 429,
 * `retry` after another retryable error), `until` when the next attempt starts, `attempt` of `max_attempts`.
 */
export type ThreadRetryWait = {
  readonly kind: "retry"
  readonly reason: "rate_limit" | "retry"
  readonly until: string
  readonly attempt: number
  readonly max_attempts: number
}

/** A thread's undelivered messages: in its own queue (taken, not yet written) or still in the gateway, and the oldest's age. */
export type ThreadBacklog = {
  readonly held: number
  readonly held_by_session: number
  readonly waiting_in_gateway: number
  readonly oldest_at: string
}

export type ThreadResultSummary = {
  readonly liveness?: import("../tools/row-liveness").RowLiveness
  readonly verification?: "unverified"
  readonly hold?: import("../tools/row-liveness").RowHold
  readonly thread: string
  readonly name: string
  /** Set when `name` is a fallback (thread-address-core `rowName`): the thread has no name of its own, so its name is no address. */
  readonly unnamed?: true
  readonly status: ThreadStatus
  readonly machine?: string
  readonly cwd: string
  readonly created_at: string
  readonly updated_at: string | null
  readonly link: string
  /** The account device that holds the thread, when it is not this device's: pass it as thread_create's `device`. */
  readonly device?: string
  /** The thread's account-wide alias, usable instead of `thread` in every thread tool. */
  readonly alias?: string
  readonly surface?: ThreadSummary["surface"]
  /** What the thread is doing (`contracts/state.ts`); a thread has no online state, `online` is a device's. */
  readonly state: ThreadState
  /** The thread's current model; absent when its engine does not report one (an older engine, an inactive thread). */
  readonly model?: ThreadModel
  /** A held thread's finer activity when its engine reports one (an older engine reports none). */
  readonly activity?: ThreadActivity
  /** With `activity: "errored"`: the failed turn's category. */
  readonly error_code?: string
  /** The current or most recent turn's id, as the prompt response names it. */
  readonly turn_id?: string
  /**
   * Set on a `running` thread whose engine sleeps between provider retries: it is waiting, not working, until `until`.
   * Absent while it works, and on an engine that does not publish the wait (senpi before #7025, another device's row).
   */
  readonly waiting_on?: ThreadRetryWait
  /** Messages sent to this thread that it has not written yet (#14428); absent when it holds none or is on another device. */
  readonly backlog?: ThreadBacklog
  /**
   * Set when the row comes from another device's cached listing (it did not answer this round): when that listing was
   * taken. Such a row is the device's last word, so it reads `inactive` (or `archived`), never `running`.
   */
  readonly as_of?: string
  readonly controls?: ThreadSummary["controls"]
  /**
   * The version of the engine holding the thread on this device, as its host names it (the engine's own version, else
   * an older host's package version). Absent for a thread no engine holds, and for another device's row (its listing does
   * not carry one yet).
   */
  readonly engine_version?: string
  /** Set when this device's thread runs an older engine than the one installed on this device (#15901). */
  readonly engine_outdated?: EngineOutdated
  /** Present only on a thread listed from disk because its endpoint stopped answering. */
  readonly error_note?: string
  /** `thread_create` only: the initial skills attached to the new thread (`initial-skills.ts`). */
  readonly skills?: readonly string[]
}

export type ThreadDelivery =
  | { readonly kind: "steer"; readonly turn_id: string }
  | { readonly kind: "new_turn"; readonly turn_id: string }
  /**
   * `waiting_on`: what the message waits on, on that device (`device`, absent when this install has no device identity):
   * an `approval` a human must answer, a `hold` on the session (a Stop, a pause), the `wake` of a session no engine runs
   * (omo#13037), `host_identity_unproven`: a live host holds the session but this caller could not prove that host, so
   * the message is stored for that host's own drain to take (omo#15197), or the `engine_turn_cap` that stopped the turn it
   * would start (senpi#7138: `reason`, e.g. `cap-per-resume-window`, and the `count` it stopped at; a person's message or a
   * Resume lifts it, a resend does not); the message runs after it.
   */
  | {
      readonly kind: "follow_up"
      readonly queue_position: number
      readonly waiting_on?:
        | {
            readonly kind: "approval" | "hold" | "wake" | "host_identity_unproven"
            readonly device?: string
            /** On a `hold`: the guarded resume that lifts an interrupted run's hold (contract row 30). */
            readonly next_action?: string
          }
        | {
            readonly kind: "engine_turn_cap"
            readonly reason: string
            readonly count: number
            readonly device?: string
            /** Who lifts the cap: a person's message or Resume, never a resend or a peer's resume. */
            readonly next_action?: string
          }
    }
  /**
   * Gateway only: the target has no answering endpoint; the message is durable and its drain takes it on the next start.
   * `next_action` names what actually brings such a session back: the explicit reopen drains the queue (#15249).
   */
  | {
      readonly kind: "queued_offline"
      readonly queue_position: number
      readonly reason?: "wake_unavailable"
      readonly next_action?: { readonly resume: "reopen"; readonly tool: "thread_create"; readonly thread: string }
    }

/**
 * What a send through the session gateway adds to a delivery result: the durable `delivery_id` and the lane the target
 * used (`start` for a turn it began on an idle session, `steer`, `follow_up`; the requested mode while it waits). The kind of endpoint that served the target is an
 * endpoint internal (#14044): only the SDK's send (`endpoint_kind`, for `omo thread send` and connectors) reports it.
 */
export type ThreadGatewayDeliveryFacts = {
  /** Fields the sender supplied but the engine did not carry (amendment 24); never their contents. */
  readonly not_carried?: readonly ["summary"]
  readonly outcome?: ReceiptOutcome
  readonly delivery_id?: string
  readonly effective_mode?: "auto" | "start" | "steer" | "follow_up"
  /** The target already held this sender's earlier message under the same collapse_key: this text was not delivered. */
  readonly collapsed?: true
}

export type ThreadAddressResolution = "id" | "exact_name" | "fuzzy"

export type ThreadReadSource = "live_host" | "session_jsonl"
export type ThreadFileReadReason = "host_busy" | "host_not_answering" | "file_cursor"

export type ThreadTranscriptItem = {
  readonly seq: number
  readonly role: "user" | "assistant" | "tool" | "system"
  readonly content: string
}

/**
 * `alias_scope: "local"` (#13104): no account could hold the alias (`alias_unavailable` says why), so it is only the
 * thread's name on its device - addressable there like any name, never account-wide.
 */
export type ThreadLocalAliasNote = {
  readonly alias_scope?: "local"
  readonly alias_unavailable?: "sign_in" | "no_registry" | "no_remote"
  /**
   * Set only when the account was gone by the alias claim, after thread_create had made the thread: the alias could
   * not become its local name (`name_conflict` with another thread, the code that refused the rename, or
   * `device_unavailable` when the rename failed with no typed refusal), so the thread keeps the name it was created with.
   */
  readonly local_name_unavailable?: ThreadErrorCode
  /**
   * Set only with `local_name_unavailable: "device_unavailable"` from a rename that failed with no typed refusal: the
   * error's message (its string form when the thrown value is not an Error), capped at 300 code points with an ellipsis,
   * so a failure in the rename path is traceable instead of a bare code.
   */
  readonly local_name_unavailable_reason?: string
}

/**
 * Set when a thread this device opened is in a folder outside the caller's workspace: every thread tool answers it
 * `scope_denied` from the caller unless `all_scope` is set, which `scope_next_action` says.
 */
export type ThreadWorkspaceNote = { readonly workspace_scope?: "outside"; readonly scope_next_action?: string }

/**
 * The first message a `thread_create` with `prompt` delivered to the thread it made (#13410): the delivery as thread_send
 * reports it, or the failure that stopped it. The thread exists either way.
 */
export type ThreadCreatePrompt =
  | ({
      readonly delivery: ThreadDelivery
      readonly deduplicated: boolean
      /** Set when the prompt is stored for a session that runs it once it is woken: do not send it again. */
      readonly next_action?: string
    } & ThreadGatewayDeliveryFacts)
  | { readonly error: ThreadToolFailure }

/** `thread_create` answers the thread it made or opened flat: its `thread` is the address to pass back. */
export type ThreadCreateResult =
  | (ThreadResultSummary & {
      readonly kind: "ok"
      readonly deduplicated: boolean
      /** The first prompt's delivery, or null when the create was given none: nothing was sent. */
      readonly prompt?: ThreadCreatePrompt | null
      readonly requested_skills?: readonly string[]
      /** The git worktree the new thread was started in, when thread_create asked for one. */
      readonly worktree?: ThreadWorktree
      /** Steps after the session was created that failed; the thread exists anyway. */
      readonly warnings?: readonly ThreadToolFailure[]
      /** The session that opened the new thread (#15221 row 25); null when no session made the call (a script, the CLI). */
      readonly created_by?: { readonly thread: string } | null
    } & ThreadLocalAliasNote &
      ThreadWorkspaceNote)
  | ThreadDataError

/**
 * One of the account's devices as `thread_list` reports it. `online` is the device's, never a thread's. `listing`:
 * `listed` when this listing holds the device's threads, `incomplete` when the device did not answer this round (its
 * threads are missing, not gone; also a device the round marked anything but answered, such as one capped by the relay's
 * page limit), `offline` when the device is not connected. `threads` counts the threads this result
 * lists on the device (this device's are the caller's scoped threads). This device's row is always present.
 */
export type ThreadDevice = {
  readonly host_counts?: { readonly answered: number; readonly unanswered: number } | null
  readonly device: string
  readonly name: string
  readonly platform?: string
  readonly kind?: string
  readonly online: boolean
  readonly last_seen: string | null
  readonly this_device: boolean
  readonly listing: "listed" | "incomplete" | "offline"
  /**
   * On another device's `incomplete` row: why its listing did not finish this round (#15258). `slow`: the round ended
   * while the device was still sending rows; `no_answer`: nothing came from it; `row_cap`: the relay's page limit stopped
   * it; `listing_loop`: it repeated a page cursor; `undelivered`: the request never reached it; `skipped`: the relay did
   * not ask it; `local_relay_not_ready` (#15128): THIS device's service holds other devices' answers for its relay
   * stream pairs (`streams_not_ready`), so the device is not slow. `listing_next_action` says what to do about it.
   */
  readonly listing_cause?: ListingCause | "local_relay_not_ready"
  readonly listing_next_action?: string
  readonly threads: number
  /** On this device's row: the inactive or archived threads this listing left out (`inactive_dropped`); absent when none were. */
  readonly dropped?: number
}

export type ThreadListResult =
  | {
      readonly kind: "ok"
      readonly threads: readonly ThreadResultSummary[]
      readonly scope: "workspace" | "all"
      readonly host_counts?: { readonly answered: number; readonly unanswered: number }
      /** Why the rows carry no `backlog`: the gateway store could not be read (#14428). The threads are still listed. */
      readonly backlog_error?: string
      /** The account's devices, this one included, when the account's devices could be listed. */
      readonly devices?: readonly ThreadDevice[]
      /**
       * Set when the account's other devices could not be listed (A5: `relay_requires_paid_plan`, or the device service is
       * unreachable), or `devices_unavailable` when only the device roster failed (the threads are still merged).
       */
      readonly remote_unavailable?: string
      /**
       * Set when the threads are listed without the account's aliases, so a missing alias is unknown, not free: the alias
       * registry could not be read (`sign_in`, or `device_unavailable`), or was not asked because the account's other devices
       * cannot be reached from here (`not_asked`): the device service is not connected, or it answered that the account's
       * plan has no relay (`plan_required`, a Free plan).
       */
      readonly aliases_unavailable?: "sign_in" | "device_unavailable" | "not_asked"
      /** More session files were in scope than one list reads (newest first): older inactive threads are left out. */
      readonly inactive_truncated?: true
      /**
       * With `inactive_truncated`: how many threads this device's listing left out unread, each inactive or archived; set
       * when the filter shows either state.
       */
      readonly inactive_dropped?: number
      /**
       * `incomplete` when an engine endpoint of this device did not answer the listing (a timeout, an auth or protocol
       * failure, not a socket that is gone): its threads may read `inactive` from their files although an engine holds
       * them. `unanswered_endpoints` counts those endpoints. Absent when every endpoint answered.
       */
      readonly listing?: "incomplete"
      readonly unanswered_endpoints?: number
      /** With `limit`: the matching threads this answer left out. */
      readonly rows_omitted?: number
    }
  | ThreadDataError

/** A query-only read of the caller's original delivery; the transcript read type stays unchanged. */
export type ThreadReceiptResult = {
  readonly kind: "ok"
  readonly thread: string
  readonly delivery_id: string
  readonly outcome: ReceiptOutcome
}

export type ThreadReadResult =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly link: string
      readonly items: readonly ThreadTranscriptItem[]
      readonly truncated: boolean
      readonly next_cursor?: string
      readonly source: ThreadReadSource
      /**
       * The approval mode the live session runs in (FAP's preset in use), for a thread on this device; absent on a file
       * read, a read of another device's thread, or when the engine says none.
       */
      readonly permission_preset?: string
      readonly state?: ThreadState
      readonly liveness?: ThreadResultSummary["liveness"]
      readonly verification?: "unverified"
      readonly hold?: ThreadResultSummary["hold"]
      /** Why a local terminal read used persisted messages. A timeout alone does not prove a running turn. */
      readonly reason?: ThreadFileReadReason
      /** A JSONL read may lack messages the owner has not flushed. */
      readonly source_incomplete?: boolean
      readonly error_note?: string
      readonly device?: string
      /** Set when the read asked to wait (`wait_ms`): how the wait ended, read before the transcript. */
      readonly wait?: ThreadWaitOutcome
      /** A `limit` over the window's ceiling (200): what was asked and what the read used (#15146). */
      readonly reduced?: { readonly limit: { readonly requested: number; readonly used: number } }
      /** Follow-ups waiting for their own turn (#15871), oldest first, under the turn id each was promised. */
      readonly queued_turns?: readonly {
        readonly turn_id: string
        readonly status: "queued"
        readonly delivery_id: string
      }[]
      /** Why this device's gateway store could not list the waiting follow-ups. */
      readonly queued_turns_error?: string
    }
  | ThreadDataError

/**
 * A `thread_read` wait (#13417). `settled`: a turn end was observed (`turn_id`), or the thread showed no run for the
 * quiet window and is idle (no `turn_id`); a snapshot's idle alone never settles it.
 * `timeout`: `wait_ms` passed with the thread still running. `cancelled`: the call was aborted. `ended`: the watch
 * could not continue (the session closed for good or the access ended; `status` names why). `not_waited`: `wait_ms` was
 * 0, so the read ran at once (#15073).
 */
export type ThreadWaitOutcome = {
  readonly outcome: "settled" | "timeout" | "cancelled" | "ended" | "not_waited"
  readonly status: string
  readonly waited_ms: number
  /** The turn whose observed end settled the wait; absent when the session showed no run and settled on its idle. */
  readonly turn_id?: string
}

export type ThreadSendResult =
  | ({
      readonly kind: "ok"
      readonly thread: string
      readonly link: string
      readonly delivery: ThreadDelivery
      /** The gateway row's sequence; absent for a session on another device, which has no row here. */
      readonly message_seq?: number
      readonly deduplicated: boolean
      readonly device?: string
      /** Set when the target (a thread on this device) runs an older engine than the one installed here; it still got the message. */
      readonly engine_outdated?: EngineOutdated & { readonly next_action: string }
    } & ThreadGatewayDeliveryFacts)
  | ThreadDataError

/**
 * #15901: the thread's holder runs `engine_version`, older (senpi CalVer, #14314) than `installed_version`, the newest
 * engine installed on the device that holds it. Claimed only by that device, never from another device's listing, a mixed
 * version scheme or an unknown version.
 */
export type EngineOutdated = { readonly engine_version: string; readonly installed_version: string }

export type ThreadInterruptBackgroundJob = {
  readonly kind: string
  readonly id: string
  readonly description?: string
}

/**
 * The background jobs the interrupted turn started (background bash sessions): `stopped` ended them, so none of them
 * wakes the thread later; `not_supported` is an engine that predates the stop, where they were left running.
 */
export type ThreadInterruptBackground =
  | {
      readonly status: "stopped"
      readonly stopped: readonly ThreadInterruptBackgroundJob[]
      readonly failed: readonly (ThreadInterruptBackgroundJob & { readonly reason: string })[]
    }
  | { readonly status: "not_supported" }

export type ThreadRetractResult =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly turn_id: string
      readonly retracted: boolean
      readonly reason: "retracted" | "too_late"
      readonly status: "queued" | "running" | "completed" | "canceled"
    }
  | ThreadDataError

export type ThreadInterruptResult =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly turn_id?: string
      readonly interrupted: boolean
      readonly background: ThreadInterruptBackground
      readonly device?: string
    }
  | ThreadDataError

/**
 * #15901 `thread_restart`. `restarted: false` with `reason: "already_current"`: this device's thread already runs the
 * installed engine, and nothing changed. `restarted: true`: the session was unloaded and reopened under the same id;
 * `engine_version` is what its holder lists after the reopen. `installed_version` is named only for this device's
 * threads (another device's install is not known here).
 */
export type ThreadRestartResult =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly device?: string
      readonly restarted: boolean
      readonly reason?: "already_current"
      readonly engine_version?: string
      readonly previous_engine_version?: string
      readonly installed_version?: string
    }
  | ThreadDataError

/**
 * `closed` is whether this call shut the session down. `reason` is always set: `closed` when it did,
 * `already_closed` when nothing live held it (the session stays as it was). `dropped_deliveries` is always set: the
 * deliveries the close handed back unread (their senders redeliver them), empty when none (omo#14234). `graceful` is
 * set when a graceful close ended the session (omo#14313): the turn it waited for, how long, the work it stopped and the
 * person's queued text it handed back.
 */
export type ThreadCloseResult =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly closed: boolean
      /** `retired`: nothing ran it and the close retired it; `already_retired`: an earlier close had (`retired.ts`). */
      readonly reason: "closed" | "already_closed" | "retired" | "already_retired"
      /**
       * `false` when the thread's own device was asked to retire it and its engine did not record that (an engine that
       * cannot retire a session by id, omo#15268): it is retired for this device only. Absent when the engine did.
       */
      readonly engine_retired?: false
      readonly dropped_deliveries: readonly string[]
      readonly graceful?: {
        readonly turn: number
        readonly waited_ms: number
        readonly stopped_wake_sources: readonly string[]
        readonly returned_user_messages: readonly string[]
      }
      readonly device?: string
    }
  | ThreadDataError

/** `thread_handoff` answers the thread it reached flat, like `thread_create`. */
export type ThreadHandoffResult =
  | (ThreadResultSummary & {
      readonly kind: "ok"
      readonly resolved_by: ThreadAddressResolution
      readonly delivery: ThreadDelivery
      /** The gateway row's sequence; absent for a session on another device, which has no row here. */
      readonly message_seq?: number
      readonly deduplicated: boolean
      readonly device?: string
    } & ThreadGatewayDeliveryFacts)
  | ThreadDataError

export type ThreadThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

export type ThreadReasoningScope = "session" | "turn"

export type ThreadRenameResult =
  | ({
      readonly kind: "ok"
      readonly thread: string
      readonly name: string
      readonly alias?: string
      readonly device?: string
    } & ThreadLocalAliasNote)
  | ThreadDataError

/** A thread's model and thinking level as its holder's state reports them. */
export type ThreadModelInEffect = { readonly model: ThreadModel; readonly thinking_level: string }

/**
 * A model switch the holder keeps until its next compaction (#14939). The holder keeps only the model: a requested
 * thinking level is not sent while the old model runs, so `thinking_level` is what the call asked for and the caller
 * sends once the switch lands.
 */
export type ThreadPendingModelSwitch = {
  readonly model: ThreadModel
  readonly thinking_level?: string
  readonly thinking_level_sent?: false
}

/**
 * `model` is the model the call asked for. `model_switch` says whether it is in effect (`applied`) or held until the
 * holder's next compaction (`after_compaction`); `in_effect` is the holder's state read after the switch settled.
 */
export type ThreadSetModelResult =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly model: ThreadModel
      readonly model_switch: "applied"
      readonly in_effect: ThreadModelInEffect
      readonly device?: string
    }
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly model: ThreadModel
      readonly model_switch: "after_compaction"
      readonly in_effect: ThreadModelInEffect
      readonly pending: ThreadPendingModelSwitch
      readonly device?: string
    }
  | ThreadDataError

/** The thread as `thread_list` would list it now, with the state its archived flag gives it. */
export type ThreadArchiveResult =
  ({ readonly kind: "ok"; readonly archived: boolean } & ThreadResultSummary) | ThreadDataError

export type ThreadSetReasoningResult =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly level: ThreadThinkingLevel
      readonly scope: ThreadReasoningScope
      readonly device?: string
    }
  | ThreadDataError

/** Where a hand-over or a metadata change was recorded (#15221 row 25); a device it did not reach is named, never dropped. */
export type ThreadLedgerSpread = {
  readonly recorded_on: readonly string[]
  readonly not_recorded: readonly { readonly device: string; readonly code: string; readonly message: string }[]
}

export type ThreadHandOverResult =
  | (ThreadLedgerSpread & {
      readonly kind: "ok"
      readonly thread: string
      readonly created_by: { readonly thread: string; readonly device?: string }
      readonly handed_over_from: string
    })
  | ThreadDataError

export type ThreadSetMetadataResult =
  (ThreadLedgerSpread & { readonly kind: "ok"; readonly thread: string }) | ThreadDataError

/**
 * When the receipt of a call made under the caller's own `idempotency_key` expires (ISO time): until then a repeat under
 * that key answers this result again and acts no second time (control/receipts.ts `RECEIPT_HORIZON_MS`, #14951).
 * Absent when the caller named no key.
 */
export type ReceiptExpiry = { readonly receipt_expires_at?: string }

export type ThreadToolResult = ReceiptExpiry &
  (
    | import("../../omo-sdk/contract/results/threads").ThreadUnloadResult
    | import("../control/resume-types").ResumeAnswer
    | ThreadHandOverResult
    | ThreadSetMetadataResult
    | ThreadCreateResult
    | ThreadListResult
    | ThreadReadResult
    | ThreadReceiptResult
    | ThreadSendResult
    | ThreadInterruptResult
    | ThreadRestartResult
    | ThreadRetractResult
    | ThreadCloseResult
    | ThreadHandoffResult
    | ThreadRenameResult
    | ThreadSetModelResult
    | ThreadSetReasoningResult
    | ThreadArchiveResult
    | import("./harnesses").HarnessesResult
  )

/** What a thread tool answers: every result above, and FAP `devices`, kept apart because its `devices` field is not thread_list's. */
export type ThreadToolAnswer = ThreadToolResult | import("./devices").DevicesResult
