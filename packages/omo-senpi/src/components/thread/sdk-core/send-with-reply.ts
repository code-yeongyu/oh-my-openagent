import type { FollowOpts, RemoteClient, SendReceipt, SendRequest, ThreadHandle } from "../../remote/index"

/** Subscribe before dispatch so even a turn that finishes before its receipt arrives is observed.
 * The person client's follow port anchors on that same receipt; no second send or independent target lookup. */
export async function sendWithReply(
  sessions: Pick<RemoteClient["sessions"], "send" | "follow">,
  thread: ThreadHandle,
  request: SendRequest,
  options: Omit<FollowOpts, "from">,
) {
  if (options.signal?.aborted)
    return {
      kind: "error",
      code: "cancelled",
      message: "The call was cancelled before it started.",
      next_action: "Call it again if it is still wanted.",
    } as const
  const anchor = Promise.withResolvers<SendReceipt>()
  const stream = sessions.follow(thread, { ...options, from: anchor.promise })
  try {
    const sent = await sessions.send(
      thread,
      request,
      options.signal === undefined ? undefined : { signal: options.signal },
    )
    if (sent.kind === "error") {
      anchor.reject(sent)
      stream.stop()
      return sent
    }
    anchor.resolve(sent.value)
    return { kind: "ok" as const, receipt: sent.value, stream }
  } catch (error) {
    anchor.reject(error)
    stream.stop()
    throw error
  }
}
