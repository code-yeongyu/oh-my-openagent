import { locateControl } from "../control/locate"
import type { Failed } from "../errors"
import { clearAlias, resolveAlias } from "../remote/lazy-ops"
import { UNKNOWN_CALLER } from "../tools/ports"
import type { ThreadCoreContext } from "./context"

/**
 * threads.aliases.resolve and .clear (#15974) over the account's alias registry, the port thread_rename and thread_create
 * set an alias through; their bodies ship in the thread client sidecar. `stop` is the omo SDK root's signal and deadline.
 * threads.aliases.set is thread_rename's alias branch (sdk-core/controls.ts rename), so it has no body here.
 */
export function createAliases(context: ThreadCoreContext) {
  const { options, controls, view } = context
  return {
    aliases: {
      resolve: (request: { readonly alias: string }, stop?: AbortSignal) =>
        context.guard(() => context.keyed.stoppable(stop, async () => resolveAlias(options.remote, request.alias))),
      clear: (request: { readonly thread: string }, stop?: AbortSignal) =>
        context.guard(() =>
          context.keyed.stoppable(stop, async () => {
            const located = await locateControl(controls, await view(), request.thread, undefined, UNKNOWN_CALLER)
            if (located.kind === "error") return located.result as Failed
            return clearAlias(
              options.remote,
              located.kind === "control" ? located.control.thread_id : located.thread_id,
            )
          }),
        ),
    },
  }
}
