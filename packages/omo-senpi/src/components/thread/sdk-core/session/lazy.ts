import type { bindThreadSession } from "../../../omo-sdk/root/bind-thread-session"
import type { waitSignal } from "../../../omo-sdk/root/wait-signal"
import type { ThreadToolSurfaceOptions } from "../../tools/ports"

/** One binding per surface; the engine owns its store and remote. The thread client already owns the live host code. */
export function lazyThreadSession(surface: ThreadToolSurfaceOptions, timers?: Parameters<typeof waitSignal>[1]) {
  let loading: Promise<ReturnType<typeof bindThreadSession>> | undefined
  return {
    get: () =>
      (loading ??= import("#omo-thread-session-runtime").then(({ threadOperations }) =>
        threadOperations.bindThreadSession(surface, timers),
      )),
    dispose: () => {
      if (loading)
        void loading.then(
          (binding) => binding.dispose(),
          () => undefined,
        )
    },
  }
}
