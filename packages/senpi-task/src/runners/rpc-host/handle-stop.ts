import type { ChildExitOutcome } from "../types"
import { sessionExitFacts } from "./exit-mapping"
import type { HostSessionPort } from "./handle-port"
import { endSessionOnHost } from "./handle-teardown"

const STOPPED_UNREACHED_REASON = "cancelled while its task host was unreachable"

export interface HandleStopHost {
  readonly taskId: string
  readonly closeGraceMs: number
  port(): HostSessionPort
  exited(): boolean
  detached(): boolean
  recovering(): boolean
  markAborted(): void
  /** The teardown the child is under: a plain close() keeps its clean close when a late reattach ends it. */
  intent(): "running" | "closed" | "terminated"
  settleClosed(): void
  settleExit(outcome: ChildExitOutcome): void
  markHostEndAnswered(): void
  recoverySettled(): Promise<void>
}

export interface HandleStop {
  requested(): boolean
  readonly stopped: Promise<void>
  markStopping(): void
  endOnHost(client: HostSessionPort): Promise<void>
  stopUnreached(reason?: string): void
  recoveryEnded(adopted: boolean): void
  stopWhenReachable(): Promise<void>
}

/**
 * The handle's side of task_cancel (omo#9403). Once a cancel is accepted the child is stopping: no
 * transport recovery brings it back, a session a recovery reopens is ended on its host, and a stop is
 * never left waiting on a recovery that ended without applying it - without a recovered port the child
 * stops on this side. A detached child (its parent shut down) is not this process's to stop: its
 * record carries the cancel to whichever revival reaches it next.
 */
export function createHandleStop(host: HandleStopHost): HandleStop {
  let requested = false
  const stopped = Promise.withResolvers<void>()
  let adoptedStop: Promise<void> | undefined

  // A cancel or terminate ends the session as terminated; a plain close() that a recovery overlapped
  // still ends as the clean close it asked for.
  const endOnHost = async (client: HostSessionPort, original = false): Promise<void> => {
    const kind = requested || host.intent() !== "closed" ? "terminated" : "closed"
    const answered = await endSessionOnHost(
      { taskId: host.taskId, closeGraceMs: host.closeGraceMs, port: () => client, confirmClose: requested },
      kind,
    )
    if (answered) host.markHostEndAnswered()
    else if (requested) {
      // A refused confirmation retains the route for liveness retries. Stop retries instead
      // use the lifecycle's path-based closer, so release this attachment before retrying.
      void client.detach().catch(() => undefined)
      if (original && host.recovering()) return
    }
    if (kind === "closed") host.settleClosed()
    else host.settleExit({ kind: "killed", facts: sessionExitFacts("terminated") })
  }
  const stopUnreached = (reason = STOPPED_UNREACHED_REASON): void =>
    host.settleExit({ kind: "killed", facts: sessionExitFacts(reason) })
  const markStopping = (): void => {
    if (requested) return
    host.markAborted()
    requested = true
    stopped.resolve()
  }

  return {
    requested: () => requested,
    stopped: stopped.promise,
    markStopping,
    endOnHost,
    stopUnreached,
    recoveryEnded: (adopted) => {
      if (!requested || host.exited() || host.detached()) return
      if (adopted) adoptedStop = endOnHost(host.port())
      else stopUnreached()
    },
    stopWhenReachable: async () => {
      // Marked first: a transport that drops while the session is being ended must find the stop
      // already recorded, so the recovery it starts ends the child instead of resuming it.
      markStopping()
      if (!host.recovering()) await endOnHost(host.port(), true)
      // A transport can disappear during abort. Join the bounded recovery, not the exit
      // waiter: a parent shutting down can detach the handle without ever publishing exit.
      if (host.recovering()) await host.recoverySettled()
      await adoptedStop
    },
  }
}
