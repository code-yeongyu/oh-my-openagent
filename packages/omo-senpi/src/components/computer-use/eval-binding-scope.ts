export interface ComputerEvalBindingScope {
  readonly sessionId: string
  readonly generation: number
  readonly cellId: string
  readonly turnIndex: number
  readonly scopeId: string
  readonly signal: AbortSignal
  readonly lifecycle: {
    readonly cell: AbortSignal
    readonly turn: AbortSignal
    readonly kernel: AbortSignal
    readonly context: AbortSignal
    readonly session: AbortSignal
  }
}

export interface ComputerEvalAdmission {
  readonly release: () => void | Promise<void>
  /** Host authority cancellation. This is never supplied by kernel input. */
  readonly signal?: AbortSignal
}

export interface ComposedSignal {
  readonly signal: AbortSignal
  dispose(): void
  /** Stops listening to the admission, and to nothing else. */
  readonly dropAdmission: () => void
}

const LIFECYCLE_KEYS = ["cell", "turn", "kernel", "context", "session"] as const

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "aborted") === "boolean" &&
    typeof Reflect.get(value, "addEventListener") === "function" &&
    typeof Reflect.get(value, "removeEventListener") === "function"
  )
}

export function validScope(scope: ComputerEvalBindingScope): boolean {
  if (scope === null || typeof scope !== "object") return false
  const lifecycle: unknown = scope.lifecycle
  return (
    typeof scope.sessionId === "string" &&
    scope.sessionId.length > 0 &&
    Number.isSafeInteger(scope.generation) &&
    scope.generation >= 1 &&
    typeof scope.cellId === "string" &&
    scope.cellId.length > 0 &&
    Number.isSafeInteger(scope.turnIndex) &&
    scope.turnIndex >= 0 &&
    typeof scope.scopeId === "string" &&
    scope.scopeId.length > 0 &&
    isAbortSignal(scope.signal) &&
    typeof lifecycle === "object" &&
    lifecycle !== null &&
    LIFECYCLE_KEYS.every((key) => isAbortSignal(Reflect.get(lifecycle, key)))
  )
}

export function scopeAborted(scope: ComputerEvalBindingScope): boolean {
  return (
    scope.signal.aborted ||
    scope.lifecycle.cell.aborted ||
    scope.lifecycle.turn.aborted ||
    scope.lifecycle.kernel.aborted ||
    scope.lifecycle.context.aborted ||
    scope.lifecycle.session.aborted
  )
}

export function composedSignal(scope: ComputerEvalBindingScope, admission?: ComputerEvalAdmission): ComposedSignal {
  const controller = new AbortController()
  const attached: Array<{ signal: AbortSignal; listener: () => void }> = []
  const dispose = () => {
    for (const { signal, listener } of attached.splice(0)) signal.removeEventListener("abort", listener)
  }
  const abort = (signal: AbortSignal) => {
    if (controller.signal.aborted) return
    controller.abort(signal.reason)
    dispose()
  }
  const signals = [
    scope.signal,
    scope.lifecycle.cell,
    scope.lifecycle.turn,
    scope.lifecycle.kernel,
    scope.lifecycle.context,
    scope.lifecycle.session,
    admission?.signal,
  ].filter(isAbortSignal)
  for (const signal of signals) {
    if (signal.aborted) {
      abort(signal)
      break
    }
    const listener = () => abort(signal)
    signal.addEventListener("abort", listener, { once: true })
    attached.push({ signal, listener })
  }
  const dropAdmission = () => {
    // It was attached last. A host may pass one of the scope's own signals, which stays attached for the scope.
    const last = attached.findLast(({ signal }) => signal === admission?.signal)
    last?.signal.removeEventListener("abort", last.listener)
  }
  return { signal: controller.signal, dispose, dropAdmission }
}

export function abortError(scope: ComputerEvalBindingScope): unknown {
  return (
    scope.signal.reason ??
    scope.lifecycle.cell.reason ??
    scope.lifecycle.turn.reason ??
    scope.lifecycle.kernel.reason ??
    scope.lifecycle.context.reason ??
    scope.lifecycle.session.reason ??
    new Error("Computer binding scope revoked")
  )
}
