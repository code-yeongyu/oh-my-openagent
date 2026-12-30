import type { FlushInput, FlushResult } from "@oh-my-opencode/senpi-task"

import type { ParentTransition } from "./runtime-context"

// The completion-notifier seam the bridge drives: flushing a session's buffered completions. During a
// parent transition (compacting / switching / shutdown) the completion push BUFFERS terminals instead
// of injecting into a mid-transition session; the bridge is the ONLY caller that releases that buffer.
export interface FlushingNotifier {
  flushBuffered(input: FlushInput): FlushResult
}

// The runtime seam: marking the live parent transition so routeCompletion sends terminals to the buffer.
export interface TransitionRuntime {
  setTransition(transition: ParentTransition): void
}

export interface SessionTransitionBridgeDeps {
  readonly runtime: TransitionRuntime
  readonly notifier: FlushingNotifier
}

export interface SessionTransitionBridge {
  onBeforeSwitch(sessionId: string | undefined): void
  /** The announced switch did not happen: the session stays open. */
  onSwitchFailed(sessionId: string | undefined): void
  onBeforeCompact(sessionId: string | undefined): void
  /** The compaction ended: applied, refused, stopped or failed. */
  onCompact(sessionId: string | undefined): void
  onShutdown(sessionId: string | undefined): void
  onSessionStart(sessionId: string | undefined): void
}

/**
 * Wire the buffered-completion round trip (todo 18 inherited obligation). Without this, notifier
 * .flushBuffered has no caller and TaskRuntimeContext.setTransition is never invoked, so completions
 * that arrive while the parent is compacting/switching/shutting down would buffer forever and leak.
 *
 * Facts overlap: a switch can be announced during a compaction, shutdown can cut short either, and
 * two switches can be pending at once (concurrent newSession/switchSession). Fork announcements
 * (session_before_fork) and tree navigation (session_before_tree/session_tree) are separate engine
 * events with no handler in this bridge. Each fact owns its own flag/counter; the runtime sees the
 * strongest active one (shutdown > switch > compact) and the buffer is released only when all are
 * inactive, so a refused switch cannot release what a compaction still holds. A DIFFERENT session
 * taking over flushes-as-dropped; the same session resuming delivers.
 */
export function createSessionTransitionBridge(deps: SessionTransitionBridgeDeps): SessionTransitionBridge {
  let compacting = false
  let switches = 0
  let shutdown = false
  let buffered: { readonly sessionId: string | undefined } | undefined

  const active = (): boolean => shutdown || switches > 0 || compacting
  const strongest = (): ParentTransition =>
    shutdown ? "session_shutdown" : switches > 0 ? "session_switching" : compacting ? "compacting" : undefined

  function sync(currentSessionId: string | undefined): void {
    if (active()) {
      deps.runtime.setTransition(strongest())
      return
    }
    const owner = buffered
    buffered = undefined
    deps.runtime.setTransition(undefined)
    if (owner === undefined || owner.sessionId === undefined) return
    const replaced = currentSessionId === undefined || currentSessionId !== owner.sessionId
    deps.notifier.flushBuffered({ sessionId: owner.sessionId, replaced })
  }

  function mark(sessionId: string | undefined): void {
    buffered = { sessionId }
    deps.runtime.setTransition(strongest())
  }

  return {
    onBeforeSwitch: (sessionId) => {
      switches += 1
      mark(sessionId)
    },
    onSwitchFailed: (sessionId) => {
      if (switches === 0) return
      switches -= 1
      sync(sessionId)
    },
    onBeforeCompact: (sessionId) => {
      compacting = true
      mark(sessionId)
    },
    onCompact: (sessionId) => {
      if (!compacting) return
      compacting = false
      sync(sessionId)
    },
    onShutdown: (sessionId) => {
      shutdown = true
      mark(sessionId)
    },
    onSessionStart: (sessionId) => {
      compacting = false
      switches = 0
      shutdown = false
      sync(sessionId)
    },
  }
}
