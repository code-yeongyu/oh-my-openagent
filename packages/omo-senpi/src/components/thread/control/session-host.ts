import { createHash } from "node:crypto"
import type { ThreadDataError, ThreadSummary } from "../contracts"
import type { ThreadToolFailure } from "../errors"
import { summary, type ThreadToolSummary } from "../tools/internals"
import type { ThreadHostSession } from "../tools/ports"
import type { ThreadWorktree, WorktreeRequest } from "../worktree/thread-worktree"

/**
 * One `open_session` as thread_create asks for it, on whichever device the host stands for: a new session (`cwd`),
 * an existing session's file (`sessionPath`), or a fork (`forkFrom`); `initialSkills` ride on the frame's context and
 * `permissionPreset` is the approval mode the new session starts in (its creator's, or one it narrowed to);
 * `provider` + `modelId` and `thinkingLevel` are the engine's launch profile (a model it cannot resolve refuses the open
 * with `model_unavailable`). Every field crosses the wire unchanged on both legs.
 */
export type SessionOpenRequest = {
  readonly cwd?: string
  readonly sessionPath?: string
  readonly forkFrom?: string
  readonly name?: string
  readonly initialSkills?: readonly string[]
  /** Nobody answers the session's prompts: the open carries the engine's refusal label (`open-context.ts`, #14649). */
  readonly refuseApprovals?: boolean
  /** The session that opened a new thread and its device (#15221 row 25), carried on the context like `initialSkills`. */
  readonly openedBy?: { readonly thread: string; readonly device: string }
  /** The new thread's metadata value (#15221 row 25), carried on the context so its hosting device stores it too. */
  readonly metadata?: unknown
  /** What each turn's answer satisfies (FAP `json_schema`, prompted), carried on the context to the hosting device's session. */
  readonly jsonSchema?: Readonly<Record<string, unknown>>
  readonly permissionPreset?: string
  readonly provider?: string
  readonly modelId?: string
  readonly thinkingLevel?: string
  /** A new git worktree to create from the repository at `cwd` on the opening device; the session starts in it. */
  readonly worktree?: WorktreeRequest
  /** The id a new session is created under (`createdThreadId`); a host without `durable_session_id` ignores it. */
  readonly durableSessionId?: string
  /** An explicit reopen of a session its engine retired (senpi#7581); sent only when that engine reports the retirement. */
  readonly reopenRetired?: true
}

/**
 * The id thread_create creates a thread on this device under (#14060): derived from the caller and the call's
 * idempotency key, UUID-shaped (version 8), so a create whose reply was lost, and a retry under the same key, find the
 * thread it made instead of making another.
 */
export function createdThreadId(callerId: string, idempotencyKey: string): string {
  const hex = createHash("sha256").update(`thread_create\0${callerId}\0${idempotencyKey}`).digest("hex")
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** The engine capability that says `open_session` forks a session on `forkFrom` (senpi#7085). */
export const OPEN_SESSION_FORK = "open_session_fork"

/**
 * The host capability that says `open_session` creates a new session under the `durableSessionId` it asks for; such a
 * host refuses a second live session under one id (`session_id_in_use`), whenever the two opens reach it.
 */
export const DURABLE_SESSION_ID = "durable_session_id"

/** A thread as the tools report it, with `device` when it is on another of the account's devices. */
/** `warnings`: steps after the session was created that failed; the thread exists and is answered anyway. */
export type HostedThread = ThreadToolSummary & {
  readonly device?: string
  /** Set when `name` is a fallback: the thread has no name of its own. */
  readonly unnamed?: true
  /** A row from another device's cached listing: when that listing was taken. */
  readonly as_of?: string
  readonly worktree?: ThreadWorktree
  readonly warnings?: readonly ThreadToolFailure[]
}

/**
 * The one thread thread_create answers on every device: the opened session's identity, folder, name, state and times
 * through `summary()`, never the rest of the engine's reply state (its lifecycle, holds, questions, endpoint facts).
 */
export function openedThread(session: ThreadHostSession): ThreadToolSummary {
  const { sessionId, durableSessionId, cwd, name, status, createdAt, updatedAt, created_at, updated_at } = session
  // An open reply carries no listing's row evidence, so `summary()` would mark the new thread `unverified`: that flag is
  // a listing's proof, not part of what thread_create answers on either leg.
  const { verification: _unverifiedListing, ...opened } = summary({
    sessionId,
    cwd,
    ...(durableSessionId === undefined ? {} : { durableSessionId }),
    ...(name === undefined ? {} : { name }),
    ...(status === undefined ? {} : { status }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(created_at === undefined ? {} : { created_at }),
    ...(updated_at === undefined ? {} : { updated_at }),
  })
  return opened
}

/** The engine's reply state as the tools report a thread (`openedThread()`), with `device` when it is not this device's. */
export type SessionOpenOutcome = { readonly kind: "ok"; readonly thread: HostedThread } | ThreadDataError

/**
 * The port thread_create opens sessions through (#12884). Which device a create lands on is placement's business
 * (`planCreate`); past that point the tool body sees only this: the device's visible threads, which a new name must not
 * collide with, and one `open`. `LocalSessionHost` is this device's operator endpoint; `RelaySessionHost` is another
 * device's engine endpoint through the device service.
 */
export type SessionHost = {
  /** The device that opens; absent when it is this one. */
  readonly device?: string
  /** The threads visible on that device: this device's address book, or the account listing's live rows of that device. */
  readonly visible: () => Promise<readonly ThreadSummary[]>
  /**
   * Whether that device's engine forks on `open_session { forkFrom }` (capability `open_session_fork`, #13031). An
   * engine without it opens a blank session instead, so thread_create refuses `fork_from` there before any open.
   */
  readonly forks: () => Promise<boolean>
  /**
   * `confirmReach`: thread_create goes on to use the new session, so another device's host first checks that its route
   * reaches the session it opened (#14394), with the name it applies or one state read. It is a hint to the host,
   * never a field of the engine's open.
   */
  readonly open: (
    request: SessionOpenRequest,
    options?: { readonly confirmReach?: boolean },
  ) => Promise<SessionOpenOutcome>
  /**
   * Another device's host only: the session that device lists under the id a create derived from its idempotency key,
   * which an earlier run under that key made though its reply was lost, finished as its open would have been (named,
   * its reach checked). Undefined when the device lists no such session: nothing proves the earlier open ran there.
   * `worktree`: the one the earlier run made for it on that device, answered with the thread as its open would have (#14569).
   */
  readonly adopt?: (
    request: { readonly durableSessionId: string; readonly name?: string; readonly worktree?: ThreadWorktree },
    options?: { readonly confirmReach?: boolean },
  ) => Promise<SessionOpenOutcome | undefined>
  /**
   * #14648: removes the worktree and branch an open of this host made, once the session in it ended (a create that rolls
   * back); answers what was left behind, if anything. Only this device's host has it.
   */
  readonly discard?: (worktree: ThreadWorktree) => Promise<ThreadDataError | undefined>
  /**
   * Another device's host only (#15002): true when an open under `durableSessionId` now cannot make a second session:
   * that device's engine creates under the asked id (`DURABLE_SESSION_ID`, so a lost open that lands later is refused
   * beside it) and answers that it holds no session or session file under it. False when either cannot be confirmed.
   */
  readonly unopened?: (durableSessionId: string) => Promise<boolean>
}
