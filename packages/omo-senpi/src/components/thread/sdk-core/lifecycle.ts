import { randomUUID } from "node:crypto"

import { askHost } from "../../../../../senpi-task/src/runners/rpc-host/host-request"
import { classifyWarmReply, type WarmAnswer } from "../../../../../senpi-task/src/runners/rpc-host/host-warm-reply"
import { callMutation } from "../../call-budget/call-deadline"
import type { ThreadToolResult } from "../contracts"
import type { GatewayEndpointRef, ReleaseSessionReply, ReleaseSessionRequest } from "../gateway/adapter"
import { resolveThreadSocket } from "../live-surface-paths"
import { adoptLocated } from "../remote/lazy-ops"
import type { ThreadCoreContext } from "./context"
import type { Failure } from "./failures"
import type { StoppedAnswer } from "./keyed"
import type { LocatedThread } from "./reads"

// The first load compiles the extension graph; a loaded host answers in well under a second (the task host's bound).
const DAEMON_WARM_TIMEOUT_MS = 60_000

export type CoreReleaseRequest = Omit<ReleaseSessionRequest, "reason">

export function createLifecycle(
  context: ThreadCoreContext,
  locate: (request: {
    readonly thread: string
    readonly all_scope?: boolean
  }) => Promise<{ readonly kind: "ok"; readonly thread: LocatedThread } | Failure>,
) {
  const { options, env, host, store } = context
  /** senpi `release_session` on the host that serves `thread`; a thrown transport failure is answered as `host_unavailable`. */
  async function releaseRow(thread: LocatedThread, request: CoreReleaseRequest): Promise<ReleaseSessionReply> {
    const releaseSession = host.gateway?.releaseSession
    if (releaseSession === undefined || thread.endpoint === null)
      return { success: false, error: "release_unsupported" }
    // The write is dispatched through the call scope first (callMutation), so a stop before it left this device ends the
    // call as not started instead of reading as a transport failure.
    return await callMutation(
      async (endpoint: GatewayEndpointRef, released: ReleaseSessionRequest): Promise<ReleaseSessionReply> => {
        try {
          return await releaseSession(endpoint, released)
        } catch (error) {
          const failure = context.fault(error)
          return { success: false, error: failure.error.code, errorData: { hint: failure.error.message } }
        }
      },
      thread.endpoint,
      { reason: "takeover", ...request },
    )
  }
  return {
    releaseRow,
    /** The root's release: the thread is located on this call, then released where it is served. */
    release: async (
      request: CoreReleaseRequest & { readonly thread: string },
      stop?: AbortSignal,
    ): Promise<
      | { readonly kind: "ok"; readonly value: ReleaseSessionReply }
      | Failure
      | Extract<ThreadToolResult, { readonly kind: "error" }>
      | StoppedAnswer
    > =>
      context.keyed.stoppable(stop, async () => {
        const { thread, ...flags } = request
        const found = await locate({ thread })
        if (found.kind === "error") return found
        return { kind: "ok" as const, value: await releaseRow(found.thread, flags) }
      }),
    /** The root's adopt (#15974): the release of a thread a host holds, answered as the launch plan that resumes it. */
    adopt: async (
      request: { readonly thread: string; readonly interrupt?: boolean; readonly force?: boolean },
      stop?: AbortSignal,
    ) =>
      context.keyed.stoppable(stop, async () => {
        const found = await locate({ thread: request.thread, all_scope: true })
        if (found.kind === "error") return found
        return await adoptLocated(found.thread, request, (flags) => releaseRow(found.thread, flags))
      }),
    /**
     * senpi's `warm` on the operator daemon (`omo daemon run`, after its ensure): the host loads omo with no session open,
     * so its thread component starts the wake and declares the delivery consumer at once (#13037 cold wake).
     */
    warm: async (): Promise<WarmAnswer> =>
      classifyWarmReply(
        await askHost(
          resolveThreadSocket(env),
          { id: `omo-daemon-warm-${randomUUID()}`, type: "warm" },
          DAEMON_WARM_TIMEOUT_MS,
          { agentDir: options.agentDir },
        ),
      ),
    dispose: async (): Promise<void> => {
      await options.remote?.sessions.close?.().catch(() => undefined)
      return store.dispose()
    },
  }
}
