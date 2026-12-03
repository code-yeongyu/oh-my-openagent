// Vendored from sisyphuslabs/omo-relay-daemon@137cf5563d8c14c9dcb4c0133c08b5953cac492f packages/local-api/src/protocol-events.ts
import type { EventOf, JsonObject, JsonValue, Status } from "./protocol.ts";
import type { MachineEvent } from "./protocol-machine.ts";
import type { DelegatedEvent } from "./protocol-delegated.ts";
import type { PresenterEvent } from "./protocol-presenter.ts";
import type { DeliveryEvent } from "./protocol-deliveries.ts";
import type {
  AttachPendingReason,
  BlobAbortReason,
  CommandRefusalReason,
  CommandUncertainReason,
  DetachReason,
  ListingSource,
  RoundDeviceState,
  RoundState,
  SessionRowState,
  UpdateNoticePhase,
  UpdatePolicy,
  UploadAbortReason,
} from "./vocabulary.ts";

// The pushed events of the local API v1. A payload too large for one line arrives as a blob (session.blob_*): the
// client reassembles it and applies it at its position (docs/local-api.md "Chunking").
export type ListingRow = {
  readonly device: string;
  readonly session_id: string;
  readonly title: string;
  readonly project: string;
  readonly path: string;
  readonly state: SessionRowState;
  readonly updated_ms: number;
  readonly source: ListingSource;
  readonly as_of: number;
  /**
   * Only on rows of a `sessions.list` with `rows: 2` (#316). `kind`: as the host reports it (`interactive`, `worker`,
   * or a kind this client does not know); absent means unknown, not interactive. `parent`: the session_id of the
   * session this one was started from, on the same device; `parent_listed` says whether that row is in the listing.
   */
  readonly kind?: string;
  readonly parent?: string;
  readonly parent_listed?: boolean;
  /**
   * Only on rows of a `sessions.list` with `rows: 3` (#935): the durable engine session id of the listed session (1-128
   * characters, as `session.locate`'s `engine_id`). Absent when the host does not report it.
   */
  readonly durable_id?: string;
  /**
   * Only on rows of a `sessions.list` with `rows: 4` (#1121): the model the session runs as its engine names it
   * (`provider` 1-64 and `id` 1-128 characters), absent when the host does not report one; and `archived: true` when
   * the engine archived the session (absent: not archived).
   */
  readonly model?: { readonly provider: string; readonly id: string };
  readonly archived?: true;
  /**
   * Only on rows of a `sessions.list` with `rows: 5`: whether the engine settled the session, on every row from a host
   * that reports it (absent: the host does not); and, only beside `settled: true`, what settled it when the engine says.
   */
  readonly settled?: boolean;
  readonly settled_by?: ListingSettledBy;
  /**
   * Only on rows of a `sessions.list` with `rows: 6` or `rows: 7` (#1447): the retry the session's holder is waiting
   * out, on a running row whose host reports one (absent: not waiting, or the host does not say).
   */
  readonly waiting?: ListingWait;
  /**
   * Only on rows of a `sessions.list` with `rows: 7` (#1447): the build of the engine holding the session, as it reports
   * it (1-128 characters), on a row that has not ended; absent when the host does not report it.
   */
  readonly engine_version?: string;
};
/**
 * A holder's retry wait (the keys keep the engine's camelCase): a rate limit or a retry, attempt `attempt` of
 * `maxAttempts` (1 <= attempt <= maxAttempts), `delayMs` (>= 0) long, ending at `until` (an ISO 8601 UTC instant).
 */
export type ListingWait = {
  readonly kind: "rate_limit" | "retry";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly until: string;
};
/** What settled a session, as its engine names it (the keys keep the engine's camelCase). */
export type ListingSettledBy =
  | { readonly kind: "user" }
  | { readonly kind: "agent"; readonly threadId?: string; readonly threadTitle?: string }
  | { readonly kind: "pr-merged" | "pr-closed"; readonly pullRequestNumber?: number }
  | { readonly kind: "inactivity"; readonly days: number };
export type StatusChanged = EventOf<"status.changed", { readonly status: Status }>;
export type SessionsRound = EventOf<
  "sessions.round",
  {
    readonly query_id: string;
    readonly state: RoundState;
    readonly devices: { readonly [device: string]: RoundDeviceState };
    /** #1602: only to a sessions.list that asked `unlisted: true`; the devices whose answer named a count. */
    readonly unlisted?: { readonly [device: string]: number };
  }
>;
export type ListingBegin = EventOf<
  "sessions.listing_begin",
  { readonly query_id: string; readonly revision: number }
>;
export type ListingRows = EventOf<
  "sessions.listing_rows",
  { readonly query_id: string; readonly revision: number; readonly rows: readonly ListingRow[] }
>;
/**
 * #1066: only on a connection that sent sessions.events.subscribe. The listing of `device` changed (a row added, ended
 * or changed); `generation` is the host's session-list generation when its answer carried one, else null. A hint to
 * list again, never the listing itself.
 */
export type SessionsListingChanged = EventOf<
  "sessions.listing_changed",
  { readonly device: string; readonly generation: number | null }
>;
export type ListingEnd = EventOf<
  "sessions.listing_end",
  { readonly query_id: string; readonly revision: number; readonly incomplete: readonly string[] }
>;

export type SnapshotBody = {
  readonly attach_id: number;
  readonly cursor: { readonly marker_id: string; readonly last_entry_id: string | null };
  readonly state: JsonObject;
  readonly entries: readonly JsonValue[];
  readonly history_truncated: boolean;
  readonly oldest_entry_id: string | null;
  /**
   * #896: only on the first snapshot of an attach that sent `from`. `delta: true`: `entries` are only those after
   * `last_entry_id` (keep yours up to it); `delta: false`: it is not in the window, `entries` are the whole window.
   */
  readonly from?: { readonly last_entry_id: string; readonly delta: boolean };
};
export type SessionSnapshot = EventOf<
  "session.snapshot",
  { readonly attach: string } & SnapshotBody
>;
export type SnapshotLoading = EventOf<
  "session.snapshot_loading",
  { readonly attach: string; readonly blob: string }
>;
export type SessionRecords = EventOf<
  "session.records",
  {
    readonly attach: string;
    readonly attach_id: number;
    readonly records: readonly JsonObject[];
    /** omo#12719: each record's stream seq, in order, increasing within the attach_id (gated by client version). */
    readonly seqs?: readonly number[];
  }
>;

// Where a reassembled blob applies: a snapshot of one attach generation, one record of its ordered stream, or one
// entry of a history page (session.read_result lists it as an entry_ref).
export type BlobTarget =
  | { readonly of: "state"; readonly position: { readonly attach_id: number } }
  | {
      readonly of: "record";
      readonly position: { readonly attach_id: number; readonly seq: number };
    }
  | {
      readonly of: "entry";
      readonly position: { readonly query_id: string; readonly entry_id: string };
    };
export type BlobOpen = EventOf<
  "session.blob_open",
  {
    readonly attach: string;
    readonly id: string;
    readonly bytes: number;
    readonly sha256: string;
  } & BlobTarget
>;
export type BlobChunk = EventOf<
  "session.blob_chunk",
  { readonly attach: string; readonly id: string; readonly off: number; readonly b: string }
>;
export type BlobDone = EventOf<
  "session.blob_done",
  { readonly attach: string; readonly id: string }
>;
export type BlobAbort = EventOf<
  "session.blob_abort",
  { readonly attach: string; readonly id: string } & (
    | { readonly reason: "too_large"; readonly query_id: string; readonly entry_id: string }
    | { readonly reason: Exclude<BlobAbortReason, "too_large"> }
  )
>;
export type AttachPending = EventOf<
  "session.attach_pending",
  { readonly attach: string; readonly reason: AttachPendingReason }
>;
export type Detached = EventOf<
  "session.detached",
  { readonly attach: string; readonly reason: DetachReason }
>;

// The evidence rule in types: a reason exists only for a refusal or an uncertain outcome, and retryable is true
// exactly for the two states in which the recipient provably cannot hold the command.
export type CommandOutcome =
  | {
      readonly state: "engine_refused";
      readonly reason: CommandRefusalReason;
      readonly retryable: false;
    }
  | {
      readonly state: "uncertain";
      readonly reason: CommandUncertainReason;
      readonly retryable: false;
    }
  | { readonly state: "not confirmed" | "not delivered: never_sent"; readonly retryable: true }
  | {
      readonly state:
        | "queued"
        | "transport_confirmed"
        | "engine_dispatched"
        | "engine_applied"
        | "engine_stale";
      readonly retryable: false;
    };
export type CommandStateEvent = EventOf<
  "session.command_state",
  { readonly command_id: string; readonly receipt?: JsonObject } & CommandOutcome
>;
export type ReadEntry =
  | { readonly kind: "entry"; readonly entry_id: string; readonly entry: JsonValue }
  | {
      readonly kind: "entry_ref";
      readonly entry_id: string;
      readonly bytes: number;
      readonly sha256: string;
    };
export type ReadResult = EventOf<
  "session.read_result",
  {
    readonly attach: string;
    readonly query_id: string;
    readonly entries: readonly ReadEntry[];
    readonly next_before: string | null;
  }
>;
export type UploadAbort = EventOf<
  "session.upload_abort",
  { readonly upload_id: string; readonly reason: UploadAbortReason }
>;

// #829 P3 (docs/local-api.md "Upgrade"): a runtime update's step, told to every client holding an attach.
export type HostUpdateNotice = EventOf<
  "host.update_notice",
  {
    readonly update_id?: string;
    readonly target_version: string;
    readonly phase: UpdateNoticePhase;
    readonly deadline_ms?: number;
    readonly policy: UpdatePolicy;
  }
>;

export type LocalEvent =
  | StatusChanged
  | SessionsRound
  | ListingBegin
  | ListingRows
  | ListingEnd
  | SessionsListingChanged
  | SessionSnapshot
  | SnapshotLoading
  | SessionRecords
  | BlobOpen
  | BlobChunk
  | BlobDone
  | BlobAbort
  | AttachPending
  | Detached
  | CommandStateEvent
  | ReadResult
  | UploadAbort
  | HostUpdateNotice
  | MachineEvent
  | DelegatedEvent
  | PresenterEvent
  | DeliveryEvent;
export type EventKind = LocalEvent["kind"];
