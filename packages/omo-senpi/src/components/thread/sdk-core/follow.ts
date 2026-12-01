import type { FollowEvent, RemoteStream, SendReceipt } from "../../remote/types"
import type { ThreadCoreContext } from "./context"
import type { createReads } from "./reads"
import type { createResolution } from "./resolution"

/** What threads.follow anchors on: the send it follows (design 6.1), the root's form of the remote module's receipt. */
export type FollowAnchor = { readonly thread: string; readonly delivery_id: string; readonly turn_id?: string }

type Resolvers = {
  readonly resolveThread: ReturnType<typeof createReads>["resolveThread"]
  readonly resolveAccountRow: ReturnType<typeof createResolution>["resolveAccountRow"]
}

/**
 * The remote module's follow and attach (remote/follow.ts, remote/attach.ts) on the thread the one resolution names,
 * through the account's listing (#15974). A session on this device is followed and attached through its own engine,
 * slice T1d's (#14931): until then it answers local_only, as the remote module does without a local attach. `stop` is
 * the omo SDK root's signal and deadline: it ends what it opened, which detaches the attach.
 */
export function createRemoteSession(context: ThreadCoreContext, { resolveThread, resolveAccountRow }: Resolvers) {
  async function remoteRow(thread: string) {
    const decided = await resolveThread({ address: thread })
    if (decided.kind === "error") return decided
    if (decided.device === null) return { kind: "local_only", thread: decided.thread } as const
    const row = await resolveAccountRow({ address: thread })
    if (row.kind !== "ok") return row
    const remote = context.options.remote
    if (remote === undefined) return { kind: "no_account" } as const
    return { kind: "ok", row, client: remote.client } as const
  }
  return {
    follow: async (request: { readonly thread: string; readonly from?: FollowAnchor }, stop?: AbortSignal) => {
      const found = await remoteRow(request.thread)
      if (found.kind !== "ok") return found
      const { session } = found.row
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
      const stream: RemoteStream<FollowEvent> = await found.client.sessions.follow(session.thread, {
        ...(stop === undefined ? {} : { signal: stop }),
        ...(from === undefined ? {} : { from }),
      })
      return { kind: "stream", thread: found.row.thread, session, stream } as const
    },
    attach: async (request: { readonly thread: string }, stop?: AbortSignal) => {
      const found = await remoteRow(request.thread)
      if (found.kind !== "ok") return found
      const attached = await found.client.attach(found.row.session.thread, stop === undefined ? {} : { signal: stop })
      return { kind: "attached", thread: found.row.thread, attached } as const
    },
  }
}
