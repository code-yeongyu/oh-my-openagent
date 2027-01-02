import { KERNEL_SOURCE } from "@oh-my-opencode/omo-computer-prelude"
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

export interface ComputerEvalLoader {
  load(): Promise<{
    /**
     * `lifetimes` outlive the call: what it took for its cell, kernel or turn is given back when they end. A result counts
     * as delivered once `accept` returned. When it throws, the call gives back what it took.
     */
    dispatch(
      toolCallId: string,
      input: unknown,
      signal: AbortSignal,
      lifetimes: ComputerEvalBindingScope["lifecycle"],
      accept: () => Promise<void>,
    ): Promise<unknown>
  }>
}

const DOCUMENTATION = `computer: use apps on this desktop. Each call passes the user's consent and safety checks. Read the computer-use skill before the first cell that uses it: this is the short list, and the skill says what each result allows.
- await computer.getApp(name, { window }?) finds an app by exact name or app key, opens it in the background when it has no window, and returns { id, window, observation, tips } with the helpers below. It lasts for this turn. When several windows fit, the error's candidates list them; pass one id as window. When several apps have the name, pass one candidate's appKey as name.
- computer.window(id) and an app have observe({ since, query, settle }?), screenshot(), click(x, y), doubleClick(x, y), scroll(x, y, dx, dy), drag({ x, y }, { x, y }), type(text), pressKey(chord), batch(actions).
- computer.ax.node(ref), computer.ax.children(ref), computer.ax.drill(ref), computer.ax.performAction(ref, name), computer.ax.setValue(ref, value); computer.displays(); computer.capabilities()
- await computer.diagnose() when a call cannot start or is refused: value.problems says what is missing on this computer, each with the action the user has to take. Tell the user; it asks for nothing and changes nothing.
screenshot() shows you the window. Every call returns a receipt whose value is the result. A failed call throws computer.ComputerError or computer.ComputerCellStopped with code, reason, step, report and auditIds; nothing after it is sent. Observe before you send more input, and never repeat an input whose result is unknown without looking.
- setValue confirms only the value the element shows. pressKey("Return") in an address field reports what the page did. A report whose effect is unverifiable was sent, not proven.
- batch takes { action: "click" | "double_click", x, y }, { action: "scroll", x, y, dx, dy }, { action: "drag", from, to }, { action: "type", text }, { action: "press_key", chord }, { action: "perform_action", ref, name }, { action: "set_value", ref, value }, { action: "screenshot" }.
Python: the same without await, with keyword arguments (getApp(name, window=...), observe(since=..., query=..., settle=...)), double_click, press_key, ax.perform_action and ax.set_value.`

/** A step is data. The nested VM behind `run` must not be reachable from a kernel that already runs code. */
function assertStepData(input: unknown): void {
  if (typeof input !== "object" || input === null) return
  if (!("code" in input) && !("action" in input && input.action === "run")) return
  throw Object.assign(new TypeError("Computer binding takes typed steps, not code"), {
    code: "COMPUTER_INVALID_ARGUMENTS",
  })
}

/**
 * Whether computer use is on. While it is, the answer changes with every stop of the user, so a call that began before
 * one stays refused after they let computer use go on.
 */
export type ComputerSwitch = () => boolean | string

export function registerComputerEvalBinding(
  host: ComputerEvalBindingHost,
  runtime: ComputerEvalLoader,
  context: () => ComputerHostContext | undefined,
  enabled: ComputerSwitch,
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
    documentation: DOCUMENTATION,
    ...KERNEL_SOURCE,
    dispatch: async (input, scope) => {
      const since = enabled()
      if (!since) throw new Error("Computer use is off")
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
        if (enabled() !== since) throw new Error("Computer use is off")
        assertLiveScope(scope)
        const loaded = await runtime.load()
        if (enabled() !== since) throw new Error("Computer use is off")
        assertLiveScope(scope)
        const freshContext = assertHostContext(scope, currentContext)
        const execution = composedSignal(scope, admission as ComputerEvalAdmission)
        try {
          if (execution.signal.aborted) {
            throw execution.signal.reason ?? new Error("Computer binding scope revoked")
          }
          const assertWanted = () => {
            if (enabled() !== since) throw new Error("Computer use is off")
            assertLiveScope(scope)
            assertHostContext(scope, freshContext)
          }
          let accepted = false
          const result = await loaded.dispatch(scope.cellId, input, execution.signal, scope.lifecycle, async () => {
            assertWanted()
            // A host may end the admission's signal with its release. That is no cancel of a call that is done.
            execution.dropAdmission()
            await releaseAdmission(admission)
            assertWanted()
            accepted = true
          })
          // An accepted result is the kernel's. Any other answer hands nothing over and may still be refused.
          if (!accepted) assertWanted()
          return result
        } finally {
          execution.dispose()
        }
      } finally {
        await releaseAdmission(admission)
      }
    },
  })
}
