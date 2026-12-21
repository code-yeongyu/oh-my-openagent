import type { ComputerHostContext } from "@oh-my-opencode/senpi-desktop-tool/registration"
import type { ComputerUseRuntime } from "./runtime-loader"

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

export interface ComputerEvalBindingHost {
  registerEvalBinding(binding: {
    name: string
    documentation: string
    javascript: string
    python: string
    dispatch(input: unknown, scope: ComputerEvalBindingScope): Promise<unknown>
  }): void
  getEvalBindings(): readonly { name: string }[]
  dispatchEvalBinding(name: string, input: unknown, scope: ComputerEvalBindingScope): Promise<unknown>
}

export function getComputerEvalBindingHost(pi: unknown): ComputerEvalBindingHost | undefined {
  const candidate = pi as Partial<ComputerEvalBindingHost>
  return typeof candidate.registerEvalBinding === "function" &&
    typeof candidate.getEvalBindings === "function" &&
    typeof candidate.dispatchEvalBinding === "function"
    ? (candidate as ComputerEvalBindingHost)
    : undefined
}

/** OmO-owned admission capability. It is injected by trusted component composition, never read from Senpi `pi`. */
export type ComputerEvalAdmissionProvider = (
  name: string,
  input: unknown,
  scope: ComputerEvalBindingScope,
) => Promise<unknown>

function composedSignal(scope: ComputerEvalBindingScope, admission?: ComputerEvalAdmission): AbortSignal {
  const controller = new AbortController()
  const signals = [
    scope.signal,
    scope.lifecycle.cell,
    scope.lifecycle.turn,
    scope.lifecycle.kernel,
    scope.lifecycle.context,
    scope.lifecycle.session,
    admission?.signal,
  ].filter((signal): signal is AbortSignal => signal !== undefined)
  const abort = (signal: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(signal.reason)
  }
  for (const signal of signals) {
    if (signal.aborted) abort(signal)
    else signal.addEventListener("abort", () => abort(signal), { once: true })
  }
  return controller.signal
}

function abortError(scope: ComputerEvalBindingScope): unknown {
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

export function registerComputerEvalBinding(
  host: ComputerEvalBindingHost,
  runtime: { load(): Promise<ComputerUseRuntime> },
  context: () => ComputerHostContext | undefined,
  enabled: () => boolean,
  admissionProvider: ComputerEvalAdmissionProvider | undefined,
): void {
  const assertLiveScope = (scope: ComputerEvalBindingScope): void => {
    if (
      scope.signal.aborted ||
      scope.lifecycle.cell.aborted ||
      scope.lifecycle.turn.aborted ||
      scope.lifecycle.kernel.aborted ||
      scope.lifecycle.context.aborted ||
      scope.lifecycle.session.aborted
    ) {
      throw scope.signal.reason ?? new Error("Computer binding scope revoked")
    }
  }
  const assertHostContext = (
    scope: ComputerEvalBindingScope,
    expected: ComputerHostContext | undefined,
  ): ComputerHostContext => {
    const current = context()
    if (current === undefined) throw new Error("Computer binding host context is unavailable")
    if (expected !== undefined && current !== expected) throw new Error("Computer binding host context changed")
    if (current.sessionManager.getSessionId() !== scope.sessionId) {
      throw new Error("Computer binding scope belongs to another session")
    }
    return current
  }

  host.registerEvalBinding({
    name: "computer",
    documentation: "computer(input) drives the desktop with consent and read/write safety controls",
    javascript: 'globalThis.computer = (input) => tool.__eval_binding__({ name: "computer", input })',
    python: 'def computer(input): return tool["__eval_binding__"](name="computer", input=input)',
    dispatch: async (input, scope) => {
      if (!enabled()) throw new Error("Computer use is off")
      if (
        !scope.sessionId ||
        !Number.isSafeInteger(scope.generation) ||
        scope.generation < 1 ||
        !scope.cellId ||
        !Number.isSafeInteger(scope.turnIndex) ||
        scope.turnIndex < 0 ||
        !scope.scopeId ||
        scope.lifecycle === undefined
      ) {
        throw new Error("Computer binding scope is stale")
      }
      assertLiveScope(scope)
      const currentContext = assertHostContext(scope, undefined)
      if (typeof admissionProvider !== "function") throw new Error("Computer binding host admission is unavailable")
      let cancelled = false
      let released = false
      const releaseAdmission = async (value: unknown): Promise<void> => {
        if (released) return
        released = true
        if (typeof value === "object" && value !== null && typeof Reflect.get(value, "release") === "function") {
          const release = Reflect.get(value, "release") as () => void | Promise<void>
          await release.call(value)
        }
      }
      const admissionPromise = admissionProvider("computer", input, scope)
      const cancellation = new Promise<never>((_, reject) => {
        const signal = composedSignal(scope)
        if (signal.aborted) {
          reject(signal.reason ?? new Error("Computer binding scope revoked"))
          return
        }
        signal.addEventListener("abort", () => reject(signal.reason ?? new Error("Computer binding scope revoked")), {
          once: true,
        })
      })
      const admission = await Promise.race([admissionPromise, cancellation]).catch(async (error: unknown) => {
        cancelled = true
        void admissionPromise.then(
          (value) => releaseAdmission(value),
          () => undefined,
        )
        throw error
      })
      if (
        cancelled ||
        scope.signal.aborted ||
        scope.lifecycle.cell.aborted ||
        scope.lifecycle.turn.aborted ||
        scope.lifecycle.kernel.aborted ||
        scope.lifecycle.context.aborted ||
        scope.lifecycle.session.aborted
      ) {
        await releaseAdmission(admission)
        throw abortError(scope)
      }
      if (
        typeof admission !== "object" ||
        admission === null ||
        typeof Reflect.get(admission, "release") !== "function"
      ) {
        throw new Error("Computer binding host admission is malformed")
      }
      try {
        if (!enabled()) throw new Error("Computer use is off")
        assertLiveScope(scope)
        const loaded = await runtime.load()
        if (!enabled()) throw new Error("Computer use is off")
        assertLiveScope(scope)
        const freshContext = assertHostContext(scope, currentContext)
        const signal = composedSignal(scope, admission as ComputerEvalAdmission)
        if (signal.aborted) throw signal.reason ?? new Error("Computer binding scope revoked")
        const result = await loaded.computerTool.execute(
          "eval-binding",
          input as Readonly<Record<string, unknown>>,
          signal,
          undefined,
          freshContext,
        )
        if (!enabled()) throw new Error("Computer use is off")
        assertLiveScope(scope)
        assertHostContext(scope, freshContext)
        return result.details.value ?? result
      } finally {
        await releaseAdmission(admission)
      }
    },
  })
}
