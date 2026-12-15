import { heldSinceLastProbe } from "../wake/held-session"
import { resolveWakeTarget } from "../wake/session-target"
import { waitWithNext } from "./result"
import type { GatewayStore } from "./store"
import type { GatewayDeliveryResult } from "./types"

/** The carrier of this process, when it runs one: it takes a requested wake row and starts the session. */
export type SameDeviceCarrier = { readonly wake: (durableId: string) => Promise<void> }

export type SameDeviceWakeOptions = {
  readonly store: GatewayStore
  readonly sessionsDirectory: string
  /**
   * `session_wake.same_device`, read per send for the TARGET session's cwd (its project's configuration); on unless
   * the machine's omo configuration opts out.
   */
  readonly enabled: (cwd: string) => boolean
  readonly carrier?: SameDeviceCarrier
}

export type SameDeviceWake = {
  /**
   * Called with a send's answer; a `queued_offline` answer for a wakeable session becomes a requested wake (5.3), unless
   * the carrier would refuse that wake: a session it found held stays closed, and the answer names the hold (#15457).
   */
  readonly afterSend: (result: GatewayDeliveryResult) => Promise<GatewayDeliveryResult>
}

export function createSameDeviceWake(options: SameDeviceWakeOptions): SameDeviceWake {
  return {
    afterSend: async (result) => {
      if (result.kind !== "ok" || result.delivery.kind !== "queued_offline") return result
      const target = resolveWakeTarget(options.sessionsDirectory, result.thread_id)
      if (target.kind !== "found" || target.session_kind !== "interactive" || target.retired !== undefined)
        return result
      if (!options.enabled(target.cwd)) return result
      const { queue_position } = result.delivery
      if (
        heldSinceLastProbe(await options.store.sessionWait.read({ durable_id: result.thread_id }), target.session_path)
      )
        return {
          ...result,
          delivery: { kind: "follow_up", queue_position, waiting_on: waitWithNext({ kind: "hold" }, result.thread_id) },
        }
      await options.store.woken.request({ durable_id: result.thread_id, session_file: target.session_path })
      if (options.carrier === undefined)
        // Keep the reopen hint the result already carries: no carrier runs, so nothing wakes it (#15249).
        return { ...result, delivery: { ...result.delivery, reason: "wake_unavailable" } }
      void options.carrier.wake(result.thread_id).catch(() => undefined)
      return { ...result, delivery: { kind: "follow_up", queue_position, waiting_on: { kind: "wake" } } }
    },
  }
}
