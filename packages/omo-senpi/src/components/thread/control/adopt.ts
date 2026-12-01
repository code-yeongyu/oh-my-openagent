import type { ReleaseDropped, ReleaseSessionReply, ReleaseSessionRequest } from "../gateway/adapter"
import { type Failed, type ThreadErrorCode, threadToolFailure } from "../errors"
import type { LocatedThread } from "../sdk-core/located-types"

/**
 * threads.adopt (#15974): the launch plan `omo daemon adopt` builds (omo-native `bin/lib/daemon-adopt.js`), as SDK data.
 * The thread is released from the host that holds it, and the answer names what the caller then launches: the session
 * file, the folder it runs in, and the user's queued input an `--interrupt` took out, to replay as its first prompts in
 * order. A message that starts with `@` is not replayed (senpi reads it as a file argument even after `--`); it stays in
 * the release reply's `dropped.user_messages`. Replacing the terminal process stays the caller's.
 */
export type AdoptPlan = {
  readonly kind: "ok"
  readonly thread: string
  readonly session_path: string
  readonly cwd: string
  readonly replay: readonly string[]
  readonly release: ReleaseSessionReply
}

type Release = (request: Omit<ReleaseSessionRequest, "reason">) => Promise<ReleaseSessionReply>

const refused = (
  code: ThreadErrorCode,
  message: string,
  next_action: string,
  details: Readonly<Record<string, unknown>>,
): Failed => ({ kind: "error", error: threadToolFailure(code, message, next_action, details) })

function dropped(...replies: readonly ReleaseSessionReply[]): ReleaseDropped {
  const deliveries: string[] = []
  const userMessages: string[] = []
  for (const reply of replies) {
    const value = reply.success ? reply.data.dropped : reply.errorData?.dropped
    deliveries.push(...(value?.deliveries ?? []))
    userMessages.push(...(value?.user_messages ?? []).filter((message) => message.trim() !== ""))
  }
  return { deliveries, user_messages: userMessages }
}

// The CLI's exit classes (daemon-adopt.js refusalExit), as codes: a host that no longer holds the session is not_found,
// a hand-over the host could not write is internal_error, a turn still running is turn_active, the rest unsupported.
const REFUSAL_CODES: Readonly<Record<string, ThreadErrorCode>> = {
  unknown_session: "not_found",
  host_unavailable: "host_unavailable",
  release_failed: "internal_error",
  internal_error: "internal_error",
  turn_active: "turn_active",
}

const REFUSAL_NEXT: Readonly<Record<string, string>> = {
  turn_active: "Adopt it with interrupt: true to stop the turn, or retry when the turn ends.",
  attached: "Adopt it with force: true to take it from the other client.",
  session_busy: "Retry when the host is done with the session.",
  host_draining: "Retry once the host has handed its sessions over.",
}

/** `release_failed` is asked once more: a teardown that got far enough answers `unknown_session`, so it is released. */
async function released(
  thread: LocatedThread,
  release: Release,
  request: Omit<ReleaseSessionRequest, "reason">,
): Promise<{ readonly reply: ReleaseSessionReply; readonly dropped: ReleaseDropped }> {
  const first = await release(request)
  if (first.success || first.error !== "release_failed") return { reply: first, dropped: dropped(first) }
  const second = await release({})
  if (second.success) return { reply: second, dropped: dropped(first, second) }
  if (second.error === "unknown_session" && thread.session_path !== null) {
    const taken = dropped(first)
    return {
      reply: {
        success: true,
        data: { released: true, session_path: thread.session_path, attachments: 0, dropped: taken },
      },
      dropped: taken,
    }
  }
  return { reply: first, dropped: dropped(first, second) }
}

export async function adoptLocated(
  thread: LocatedThread,
  request: { readonly interrupt?: boolean; readonly force?: boolean },
  release: Release,
): Promise<AdoptPlan | Failed> {
  if (thread.device !== undefined)
    return refused(
      "unsupported",
      `The thread ${thread.address ?? thread.thread_id} is on another device; it is adopted only on the device that serves it.`,
      "Adopt it on the device that serves it.",
      { reason: "release_unsupported", thread: thread.thread_id },
    )
  if (thread.surface === "tui" || thread.endpoint?.kind === "tui")
    return refused(
      "unsupported",
      `${thread.thread_id} is already a terminal session.`,
      "Use the terminal that runs it.",
      { reason: "already_terminal", thread: thread.thread_id },
    )
  if (!thread.alive || thread.endpoint === null)
    return refused(
      "not_found",
      `No running host holds ${thread.thread_id}.`,
      "Resume it from its session file with an interactive launch instead.",
      { reason: "not_running", thread: thread.thread_id },
    )
  const { reply, dropped: taken } = await released(thread, release, {
    ...(request.interrupt === true ? { interrupt: true } : {}),
    ...(request.force === true ? { force: true } : {}),
  })
  if (!reply.success)
    return refused(
      REFUSAL_CODES[reply.error] ?? "unsupported",
      `The host refused to hand ${thread.thread_id} over: ${reply.error}.`,
      REFUSAL_NEXT[reply.error] ?? "Retry; if it is refused again, adopt it from the omo command.",
      {
        reason: reply.error,
        thread: thread.thread_id,
        ...(reply.errorData?.busy === undefined ? {} : { busy: reply.errorData.busy }),
        ...(taken.user_messages.length === 0 ? {} : { dropped: taken }),
      },
    )
  return {
    kind: "ok",
    thread: thread.thread_id,
    session_path: reply.data.session_path,
    cwd: thread.cwd,
    replay: taken.user_messages.filter((message) => !message.startsWith("@")),
    release: { ...reply, data: { ...reply.data, dropped: taken } },
  }
}
