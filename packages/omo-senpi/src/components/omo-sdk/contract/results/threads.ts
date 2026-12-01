import type {
  ModelsResult,
  ThreadArchiveResult,
  ThreadCloseResult,
  ThreadCreateResult,
  ThreadHandoffResult,
  ThreadInterruptResult,
  ThreadListResult,
  ThreadLocalAliasNote,
  ThreadReadResult,
  ThreadReceiptResult,
  ThreadRenameResult,
  ThreadRetractResult,
  ThreadSendResult,
  ThreadSetModelResult,
  ThreadSetReasoningResult,
  ThreadUnloadResult,
  ThreadWaitOutcome,
} from "../../../thread/contracts/results"
import type { DevicesResult } from "../../../thread/contracts/devices"
import type { HarnessesResult } from "../../../thread/contracts/harnesses"
import type { ResumeAnswer } from "../../../thread/control/resume-types"
import type { ReleaseSessionReply } from "../../../thread/gateway/adapter"
import type { GatewayDeliverySuccess } from "../../../thread/gateway/types"
import type { LocatedThread } from "../../../thread/sdk-core/located-types"
import type { FollowEvent, FollowOutcome, JsonObject, ReadPage, SessionDetail, SessionRow } from "../../../remote/types"

// What each threads.* call answers (first-party design 4.4): the thread contract's ok branch, kept as it is persisted
// and printed, and for the calls the thread SDK does not have yet, an ok record in the same form whose body is the
// remote module's or the engine's own answer.
type Ok<Body> = { readonly kind: "ok"; readonly thread: string } & Body

export type {
  ModelsResult,
  ThreadArchiveResult,
  ThreadCloseResult,
  ThreadCreateResult,
  ThreadHandoffResult,
  ThreadInterruptResult,
  ThreadListResult,
  ThreadReadResult,
  ThreadReceiptResult,
  ThreadRenameResult,
  ThreadRetractResult,
  ThreadSendResult,
  ThreadSetModelResult,
  ThreadSetReasoningResult,
  ThreadUnloadResult,
}

/**
 * The tool's send answer plus `endpoint_kind` (design amendment on the send answer, P1b): the kind of endpoint this
 * device queued the delivery for, as `omo thread send --json` prints it. Absent when another device took the delivery.
 */
export type ThreadSendAnswer =
  | (Extract<ThreadSendResult, { readonly kind: "ok" }> & {
      readonly endpoint_kind?: GatewayDeliverySuccess["endpoint_kind"]
    })
  | Exclude<ThreadSendResult, { readonly kind: "ok" }>

/** threads.harnesses: FAP `harnesses`, the agents this device can start a thread on. */
export type ThreadHarnessesResult = HarnessesResult

/** threads.devices: FAP `devices`, the account's devices a thread can be created on, by name (no ids). */
export type ThreadDevicesResult = DevicesResult

/** threads.resume (contract row 30): the receipt of the guarded resume, or the hold that stands and who can lift it. */
export type ThreadResumeResult = ResumeAnswer

export type ThreadReadAfterWaitResult = Exclude<ThreadReadResult, { readonly kind: "error" }> & {
  readonly wait: ThreadWaitOutcome
}

/** The canonical address and the row it resolved to; `thread` is the string every surface takes back (design 5). */
export type ThreadResolveResult =
  Ok<{ readonly session: SessionRow; readonly device: string }> | ThreadResolveIdentifiers

/**
 * A session principal's answer (security design 4.6, the owner's decision on revision 22): identifiers only, the thread
 * id and its device id (null: this device, with no account), never a row, an endpoint, a path or another identity.
 */
export type ThreadResolveIdentifiers = Ok<{ readonly id: string; readonly device: string | null }>

/** A session principal's located thread carries no endpoint and no session file path (the same decision). */
export type SessionLocatedThread = Omit<LocatedThread, "endpoint" | "session_path">

export type ThreadLocateResult = Ok<{ readonly located: LocatedThread | SessionLocatedThread }>

export type ThreadEntriesResult = Ok<{ readonly page: ReadPage }>

/** The engine's message list cut to the budget from the newest message back, oldest first; `truncated` when older ones did not fit. */
export type ThreadMessagesResult = Ok<{
  readonly messages: readonly JsonObject[]
  readonly truncated: boolean
  readonly total_items: number
  readonly max_bytes: number
  /** The asked max_bytes passed the 1 MiB cap: `max_bytes` is the cap the read took (never a refusal). */
  readonly clamped?: true
}>

export type ThreadGetResult = Ok<{ readonly session: SessionDetail }>

export type ThreadWaitResult = Ok<{ readonly wait: ThreadWaitOutcome }>

/** The remote stream's nonterminal events; its own `end` and `failed` become the root stream's one terminal event. */
export type ThreadFollowEvent = Exclude<FollowEvent, { readonly kind: "end" | "failed" }>
export type ThreadFollowOutcome = FollowOutcome

/** The engine's own `release_session` reply, kept as the value: release is one of the 4.4 exceptions. */
export type ThreadReleaseResult = ReleaseSessionReply

/** The launch plan `omo daemon adopt` builds today: what to start, where, and the queued prompts to replay in order. */
export type ThreadAdoptResult = Ok<{
  readonly session_path: string
  readonly cwd: string
  readonly replay: readonly string[]
  readonly release: ReleaseSessionReply
}>

export type ThreadAliasResolveResult = Ok<{ readonly alias: string; readonly device?: string }>

/**
 * thread_rename's alias branch: with no account to hold the alias, it changed nothing account-wide and named the thread by
 * it on its device instead (`alias_scope: "local"`, #13104), as the tool answers today.
 */
export type ThreadAliasSetResult = Ok<{ readonly alias: string } & ThreadLocalAliasNote>

export type ThreadAliasClearResult = Ok<{ readonly alias: string | null }>
