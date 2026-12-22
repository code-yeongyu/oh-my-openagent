import type { ComputerHostContext } from "@oh-my-opencode/senpi-desktop-tool/registration"
import {
  abortError,
  composedSignal,
  scopeAborted,
  validScope,
  type ComputerEvalAdmission,
  type ComputerEvalBindingScope,
} from "./eval-binding-scope"

export type { ComputerEvalAdmission, ComputerEvalBindingScope } from "./eval-binding-scope"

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
  if (typeof pi !== "object" || pi === null) return undefined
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

export interface ComputerEvalRuntime {
  load(): Promise<{
    readonly computerTool: {
      execute(
        toolCallId: string,
        input: Readonly<Record<string, unknown>>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        context: ComputerHostContext,
      ): Promise<{ readonly details: { readonly value?: unknown } }>
    }
  }>
}

/** A step is data. The nested VM behind `run` must not be reachable from a kernel that already runs code. */
function assertStepData(input: unknown): void {
  if (typeof input !== "object" || input === null) return
  if (!("code" in input) && !("action" in input && input.action === "run")) return
  throw Object.assign(new TypeError("Computer binding takes typed steps, not code"), {
    code: "COMPUTER_INVALID_ARGUMENTS",
  })
}

export function registerComputerEvalBinding(
  host: ComputerEvalBindingHost,
  runtime: ComputerEvalRuntime,
  context: () => ComputerHostContext | undefined,
  enabled: () => boolean,
  admissionProvider: ComputerEvalAdmissionProvider | undefined,
): void {
  const assertLiveScope = (scope: ComputerEvalBindingScope): void => {
    if (scopeAborted(scope)) throw abortError(scope)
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
      if (!validScope(scope)) throw new Error("Computer binding scope is stale")
      assertLiveScope(scope)
      const currentContext = assertHostContext(scope, undefined)
      assertStepData(input)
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
      const cancellation = composedSignal(scope)
      const cancellationPromise = new Promise<never>((_, reject) => {
        if (cancellation.signal.aborted) {
          reject(cancellation.signal.reason ?? new Error("Computer binding scope revoked"))
          return
        }
        cancellation.signal.addEventListener(
          "abort",
          () => reject(cancellation.signal.reason ?? new Error("Computer binding scope revoked")),
          { once: true },
        )
      })
      let admission: unknown
      try {
        admission = await Promise.race([admissionPromise, cancellationPromise])
      } catch (error: unknown) {
        cancelled = true
        void admissionPromise.then(
          (value) => releaseAdmission(value).catch(() => undefined),
          () => undefined,
        )
        throw error
      } finally {
        cancellation.dispose()
      }
      if (cancelled || scopeAborted(scope)) {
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
        const execution = composedSignal(scope, admission as ComputerEvalAdmission)
        try {
          if (execution.signal.aborted) {
            throw execution.signal.reason ?? new Error("Computer binding scope revoked")
          }
          const result = await loaded.computerTool.execute(
            "eval-binding",
            input as Readonly<Record<string, unknown>>,
            execution.signal,
            undefined,
            freshContext,
          )
          if (!enabled()) throw new Error("Computer use is off")
          assertLiveScope(scope)
          assertHostContext(scope, freshContext)
          return result.details.value ?? result
        } finally {
          execution.dispose()
        }
      } finally {
        await releaseAdmission(admission)
      }
    },
  })
}
