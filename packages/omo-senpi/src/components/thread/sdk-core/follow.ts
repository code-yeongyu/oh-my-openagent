import type { FollowEvent, RemoteStream, SendReceipt } from "../../remote/types"
import type { ThreadCoreContext } from "./context"
import type { createReads } from "./reads"
import type { createResolution } from "./resolution"

/** What threads.follow anchors on: the send it follows (design 6.1), the root's form of the remote module's receipt. */
export type FollowAnchor = { readonly thread: string; readonly delivery_id: string; readonly turn_id?: string }

/**
 * threads.follow (#15974): the remote module's `sessions.follow` (remote/follow.ts) on the thread the one resolution
 * names, through the account's listing, so its status changes, turn ends and the turn's stream are the module's own.
 * `stop` is the omo SDK root's signal and deadline: it ends the follow, which detaches the attach it opened.
 */
export function createFollow(
  context: ThreadCoreContext,
  resolveThread: ReturnType<typeof createReads>["resolveThread"],
  resolveAccountRow: ReturnType<typeof createResolution>["resolveAccountRow"],
) {
  return async (request: { readonly thread: string; readonly from?: FollowAnchor }, stop?: AbortSignal) => {
    // A session on this device is followed through its own engine, slice T1d's (#14931): until then it answers local_only,
    // as the remote module's follow does without a local attach.
    const decided = await resolveThread({ address: request.thread })
    if (decided.kind === "error") return decided
    if (decided.device === null) return { kind: "local_only", thread: decided.thread } as const
    const row = await resolveAccountRow({ address: request.thread })
    if (row.kind !== "ok") return row
    const remote = context.options.remote
    if (remote === undefined) return { kind: "no_account" } as const
    const { session } = row
    const from: SendReceipt | undefined =
      request.from === undefined
        ? undefined
        : {
            thread: session.thread,
            device: session.device,
            delivery_id: request.from.delivery_id,
            ...(request.from.turn_id === undefined ? {} : { turn_id: request.from.turn_id }),
            lane: "started",
          }
    const stream: RemoteStream<FollowEvent> = await remote.client.sessions.follow(session.thread, {
      ...(stop === undefined ? {} : { signal: stop }),
      ...(from === undefined ? {} : { from }),
    })
    return { kind: "stream", thread: row.thread, session, stream } as const
  }
}
