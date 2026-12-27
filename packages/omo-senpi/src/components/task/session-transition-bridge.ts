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
 * Contract: a transition edge marks the runtime (so the completion push buffers) and remembers the
 * transitioning session id; the next resume edge of the SAME session flushes-and-delivers, while a
 * DIFFERENT session taking over flushes-as-dropped (the notification_dropped path).
 */
export function createSessionTransitionBridge(deps: SessionTransitionBridgeDeps): SessionTransitionBridge {
  let marked: { readonly transition: ParentTransition; readonly sessionId: string | undefined } | undefined

  function mark(transition: Exclude<ParentTransition, undefined>, sessionId: string | undefined): void {
    deps.runtime.setTransition(transition)
    marked = { transition, sessionId }
  }

  // Resolve a resume edge: deliver the buffer when the same session returns, drop it when replaced.
  function resolve(currentSessionId: string | undefined): void {
    const buffered = marked?.sessionId
    deps.runtime.setTransition(undefined)
    marked = undefined
    if (buffered === undefined) return
    const replaced = currentSessionId === undefined || currentSessionId !== buffered
    deps.notifier.flushBuffered({ sessionId: buffered, replaced })
  }

  // An end counts only for the transition it ends: a shutdown stays marked when the compaction it cut short ends, and
  // a compaction when a switch announced during it is refused.
  const endOf =
    (transition: ParentTransition) =>
    (sessionId: string | undefined): void => {
      if (marked?.transition === transition) resolve(sessionId)
    }

  return {
    onBeforeSwitch: (sessionId) => mark("session_switching", sessionId),
    // The SAME session resumes after either, so its completion buffer is delivered, never dropped.
    onSwitchFailed: endOf("session_switching"),
    onBeforeCompact: (sessionId) => mark("compacting", sessionId),
    onShutdown: (sessionId) => mark("session_shutdown", sessionId),
    onCompact: endOf("compacting"),
    onSessionStart: (sessionId) => resolve(sessionId),
  }
}
