import type { AttachHandle, DeviceRow, FollowEvent, R, RemoteStream, SendReceipt, ThreadHandle } from "../../remote"
import { reportUnexpected } from "../../omo-sdk/unexpected-port"
import { threadToolFailure } from "../errors"
import type { ThreadCoreContext } from "./context"
import type { createReads } from "./reads"
import type { createResolution } from "./resolution"

/** What threads.follow anchors on: the send it follows (design 6.1), the root's form of the remote module's receipt. */
export type FollowAnchor = { readonly thread: string; readonly delivery_id: string; readonly turn_id?: string }

/** Where a follow's thread lives, as a send's receipt names it: its address and the device that holds it. */
export type FollowTarget = { readonly thread: ThreadHandle; readonly device: DeviceRow }

type Resolvers = {
  readonly resolveThread: ReturnType<typeof createReads>["resolveThread"]
  readonly resolveAccountRow: ReturnType<typeof createResolution>["resolveAccountRow"]
}

type Leg = {
  readonly target: FollowTarget
  readonly follow: (opts: {
    readonly signal?: AbortSignal
    readonly from?: SendReceipt | Promise<SendReceipt>
  }) => RemoteStream<FollowEvent>
  readonly attach: (signal?: AbortSignal) => R<AttachHandle>
}

/**
 * The remote module's follow and attach (remote/follow.ts, remote/attach.ts) on the thread the one resolution names. A
 * session on another device is followed through the account's client; a session on this device through its own engine
 * (#14931), the host's attach of it carrying the same follow and attach (`thisDeviceSession`, from the thread client
 * sidecar), so the two legs differ only in what opens the attach. `stop` is the omo SDK root's signal and deadline: it
 * ends what it opened, which detaches the attach.
 */
export function createRemoteSession(context: ThreadCoreContext, { resolveThread, resolveAccountRow }: Resolvers) {
  async function localLeg(thread: string) {
    const attach = context.host.attachSession
    if (attach === undefined)
      return {
        kind: "error",
        error: threadToolFailure(
          "unsupported",
          "This device's host cannot attach to its sessions.",
          "Address a session on another device, or read this one with threads.read.",
          { feature: "local_attach" },
        ),
      } as const
    const session = (await context.view()).sessions.find(
      (candidate) => (candidate.durableSessionId ?? candidate.sessionId) === thread,
    )
    if (session === undefined)
      return {
        kind: "error",
        error: threadToolFailure("not_resumable", "The thread has no live owner.", "Retry when the target is live."),
      } as const
    const { thisDeviceSession } = await import("#omo-thread-client-runtime")
    const handle = thread as ThreadHandle
    const local = thisDeviceSession({
      sender: { kind: "cli", uid: String(context.options.uid) },
      ...(context.options.remoteTimers === undefined ? {} : { timers: context.options.remoteTimers }),
      onUnexpected: (error: unknown) => void reportUnexpected(context.options.onUnexpected, error),
      thread: handle,
      attach: () =>
        attach({
          device: "local",
          sessionId: session.sessionId,
          durableId: thread,
          ...(session.socket === undefined ? {} : { socket: session.socket }),
        }),
    })
    const leg: Leg = {
      target: { thread: handle, device: local.device },
      follow: (opts) => local.follow(opts),
      attach: (signal) => local.attach(signal === undefined ? {} : { signal }),
    }
    return { kind: "ok", thread, leg } as const
  }

  async function remoteLeg(thread: string) {
    const row = await resolveAccountRow({ address: thread })
    if (row.kind !== "ok") return row
    const remote = context.options.remote
    if (remote === undefined) return { kind: "no_account" } as const
    const { session } = row
    const leg: Leg = {
      target: { thread: session.thread, device: session.device },
      follow: (opts) => remote.client.sessions.follow(session.thread, opts),
      attach: (signal) => remote.client.attach(session.thread, signal === undefined ? {} : { signal }),
    }
    return { kind: "ok", thread: row.thread, leg } as const
  }

  async function legOf(thread: string) {
    const decided = await resolveThread({ address: thread })
    if (decided.kind === "error") return decided
    return decided.device === null ? await localLeg(decided.id) : await remoteLeg(thread)
  }

  return {
    // `sent`: the receipt of a send this follow was opened for and that is not made yet (threads.sendAndFollow), so the
    // follow holds every record until it is known and ends on that send's own turn.
    follow: async (
      request: { readonly thread: string; readonly from?: FollowAnchor },
      stop?: AbortSignal,
      sent?: Promise<SendReceipt>,
    ) => {
      const found = await legOf(request.thread)
      if (found.kind !== "ok") return found
      const { target } = found.leg
      const from: SendReceipt | Promise<SendReceipt> | undefined =
        request.from === undefined
          ? sent
          : {
              thread: target.thread,
              device: target.device,
              delivery_id: request.from.delivery_id,
              ...(request.from.turn_id === undefined ? {} : { turn_id: request.from.turn_id }),
              lane: "started",
            }
      const stream = found.leg.follow({
        ...(stop === undefined ? {} : { signal: stop }),
        ...(from === undefined ? {} : { from }),
      })
      return { kind: "stream", thread: found.thread, target, stream } as const
    },
    attach: async (request: { readonly thread: string }, stop?: AbortSignal) => {
      const found = await legOf(request.thread)
      if (found.kind !== "ok") return found
      return { kind: "attached", thread: found.thread, attached: await found.leg.attach(stop) } as const
    },
  }
}
