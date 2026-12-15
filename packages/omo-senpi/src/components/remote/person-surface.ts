import type { RemoteThreadSurface } from "../thread/remote/ports"
import type { FollowOpts, SendReceipt, SendRequest, ThreadHandle } from "./types"
import type { RemoteClient } from "./client"
import { remoteSessionsPort } from "./port/sessions-port"

/**
 * Seam 5 (#13414 4c-2): the thread surface over a person client, for the one typed-address resolver (resolveTypedAddress
 * reads a RemoteThreadSurface) and the relay check. Its sessions port borrows the client's shared connection and dials
 * its own only for an open, so it never closes the client's; the caller closes the port (its attach pool's timers) and
 * then the client. A person at a terminal is no thread chain: records pass unstamped.
 */
export const personSurface = (client: RemoteClient, version: string) => ({
  client,
  sessions: remoteSessionsPort(version, client),
  chain: { stamp: (record) => record } satisfies RemoteThreadSurface["chain"],
  // Observe before dispatch so an early reply can bind to this same person client's send receipt.
  async sendWithReply(thread: ThreadHandle, request: SendRequest, options: Omit<FollowOpts, "from">) {
    const { sessions } = client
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
  },
})
