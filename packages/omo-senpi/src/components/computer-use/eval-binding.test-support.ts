import type { ChildEngine } from "@oh-my-opencode/omo-computer-sdk"
import type { ComputerHostContext } from "@oh-my-opencode/senpi-desktop-tool/registration"

import type { ComputerEvalBindingHost, ComputerEvalBindingScope, ComputerEvalLoader } from "./eval-binding"

/** What the binding does not ask of an engine yet. */
export const UNASKED = {
  appInFront: async () => undefined,
  isStopped: async () => false,
  diagnose: () => Promise.reject(new Error("this fake has no diagnosis")),
  liftStop: async () => "none",
  grantForeground: async () => {},
  userMessage: async () => {},
  releaseDesktop: async () => {},
} satisfies Partial<ChildEngine>

export type ListenerCounts = { added: number; removed: number; active: number }

export interface TrackedSignal {
  readonly controller: AbortController
  readonly signal: AbortSignal
  readonly counts: ListenerCounts
}

type AbortListener = Parameters<AbortSignal["addEventListener"]>[1]
type AddOptions = Parameters<AbortSignal["addEventListener"]>[2]
type RemoveOptions = Parameters<AbortSignal["removeEventListener"]>[2]

export function tracked(): TrackedSignal {
  const controller = new AbortController()
  const signal = controller.signal
  const counts: ListenerCounts = { added: 0, removed: 0, active: 0 }
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  Object.defineProperty(signal, "addEventListener", {
    configurable: true,
    value: (type: string, listener: AbortListener, options?: AddOptions) => {
      if (type === "abort") {
        counts.added += 1
        counts.active += 1
      }
      add(type, listener, options)
    },
  })
  Object.defineProperty(signal, "removeEventListener", {
    configurable: true,
    value: (type: string, listener: AbortListener, options?: RemoveOptions) => {
      if (type === "abort") {
        counts.removed += 1
        counts.active -= 1
      }
      remove(type, listener, options)
    },
  })
  return { controller, signal, counts }
}

export interface ScopeFixture {
  readonly scope: ComputerEvalBindingScope
  readonly tracked: readonly TrackedSignal[]
  readonly main: TrackedSignal
  readonly cell: TrackedSignal
  readonly turn: TrackedSignal
  readonly kernel: TrackedSignal
  readonly context: TrackedSignal
  readonly session: TrackedSignal
}

export function scope(): ScopeFixture {
  const main = tracked()
  const cell = tracked()
  const turn = tracked()
  const kernel = tracked()
  const context = tracked()
  const session = tracked()
  return {
    main,
    cell,
    turn,
    kernel,
    context,
    session,
    tracked: [main, cell, turn, kernel, context, session],
    scope: {
      sessionId: "session-1",
      generation: 1,
      cellId: "cell-1",
      turnIndex: 0,
      scopeId: "scope-1",
      signal: main.signal,
      lifecycle: {
        cell: cell.signal,
        turn: turn.signal,
        kernel: kernel.signal,
        context: context.signal,
        session: session.signal,
      },
    },
  }
}

export type TestBinding = {
  name: string
  dispatch(input: unknown, scope: unknown): Promise<unknown>
}

export function host(): ComputerEvalBindingHost & { binding?: TestBinding } {
  const value: ComputerEvalBindingHost & { binding?: TestBinding } = {
    registerEvalBinding(binding) {
      value.binding = binding
    },
    getEvalBindings: () => (value.binding === undefined ? [] : [{ name: value.binding.name }]),
    dispatchEvalBinding: (_name, input, currentScope) =>
      value.binding === undefined
        ? Promise.reject(new Error("binding unavailable"))
        : value.binding.dispatch(input, currentScope),
  }
  return value
}

export function bindingOf(hostValue: ComputerEvalBindingHost & { binding?: TestBinding }): TestBinding {
  if (hostValue.binding === undefined) throw new Error("binding was not registered")
  return hostValue.binding
}

export function runtime(sink: (signal: AbortSignal) => Promise<unknown>): ComputerEvalLoader {
  return {
    load: async () => ({
      dispatch: (_toolCallId: string, _input: unknown, signal: AbortSignal) => sink(signal),
    }),
  }
}

export const HOST_CONTEXT: ComputerHostContext = {
  cwd: "/work",
  model: undefined,
  sessionManager: {
    getSessionId: () => "session-1",
    getSessionDir: () => "/work/session",
  },
}
