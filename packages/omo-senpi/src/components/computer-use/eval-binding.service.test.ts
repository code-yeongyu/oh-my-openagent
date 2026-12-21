import { describe, expect, test } from "bun:test"
import {
  registerComputerEvalBinding,
  type ComputerEvalBindingHost,
  type ComputerEvalBindingScope,
} from "./eval-binding"
import type { ComputerUseRuntime } from "./runtime-loader"
import type { ComputerHostContext } from "@oh-my-opencode/senpi-desktop-tool/registration"

function scope(): {
  value: ComputerEvalBindingScope
  controller: AbortController
  lifecycle: Record<string, AbortController>
} {
  const controller = new AbortController()
  const lifecycle = {
    cell: new AbortController(),
    turn: new AbortController(),
    kernel: new AbortController(),
    context: new AbortController(),
    session: new AbortController(),
  }
  return {
    controller,
    lifecycle,
    value: {
      sessionId: "session-1",
      generation: 1,
      cellId: "cell-1",
      turnIndex: 0,
      scopeId: "scope-1",
      signal: controller.signal,
      lifecycle: Object.fromEntries(
        Object.entries(lifecycle).map(([key, value]) => [key, value.signal]),
      ) as ComputerEvalBindingScope["lifecycle"],
    },
  }
}

type TestBinding = {
  name: string
  dispatch(input: unknown, scope: ComputerEvalBindingScope): Promise<unknown>
}
function host(): ComputerEvalBindingHost & { binding?: TestBinding } {
  const value: ComputerEvalBindingHost & { binding?: TestBinding } = {
    registerEvalBinding(binding) {
      value.binding = binding
    },
    getEvalBindings: () => (value.binding === undefined ? [] : [{ name: value.binding.name }]),
    dispatchEvalBinding: (_name, input, currentScope) =>
      value.binding === undefined
        ? Promise.reject(new Error("binding unavailable"))
        : (value.binding as TestBinding).dispatch(input, currentScope),
  }
  return value
}

function bindingOf(hostValue: ComputerEvalBindingHost & { binding?: TestBinding }): TestBinding {
  if (hostValue.binding === undefined) throw new Error("binding was not registered")
  return hostValue.binding
}

function runtime(sink: (signal: AbortSignal) => Promise<unknown>) {
  return {
    load: async () =>
      ({
        computerTool: { execute: (_name: string, _input: unknown, signal: AbortSignal) => sink(signal) },
      }) as unknown as ComputerUseRuntime["computerTool"],
  } as unknown as { load(): Promise<ComputerUseRuntime> }
}

const HOST_CONTEXT: ComputerHostContext = {
  cwd: "/work",
  model: undefined,
  sessionManager: {
    getSessionId: () => "session-1",
    getSessionDir: () => "/work/session",
  },
}

describe("trusted eval admission lifecycle", () => {
  test("does not load the runtime before admission", async () => {
    const h = host()
    let loads = 0
    registerComputerEvalBinding(
      h,
      {
        load: async () => {
          loads += 1
          return { computerTool: { execute: async () => ({ ok: true }) } } as unknown as ComputerUseRuntime
        },
      },
      () => HOST_CONTEXT,
      () => true,
      async () => {
        throw new Error("consent required")
      },
    )
    await expect(bindingOf(h).dispatch({}, scope().value)).rejects.toThrow("consent required")
    expect(loads).toBe(0)
  })

  test("cancels pending admission and releases a late grant once", async () => {
    const h = host()
    let resolveAdmission!: (value: unknown) => void
    const pending = new Promise<unknown>((resolve) => {
      resolveAdmission = resolve
    })
    let releases = 0
    let admissionEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      admissionEntered = resolve
    })
    registerComputerEvalBinding(
      h,
      runtime(async () => ({ ok: true })),
      () => HOST_CONTEXT,
      () => true,
      async () => {
        admissionEntered()
        return pending
      },
    )
    const current = scope()
    const call = bindingOf(h).dispatch({}, current.value)
    await entered
    current.controller.abort(new Error("authority revoked"))
    await expect(call).rejects.toThrow("authority revoked")
    await new Promise<void>((resolve) => {
      resolveAdmission({
        release: () => {
          releases += 1
          resolve()
        },
      })
    })
    expect(releases).toBe(1)
  })

  test("composes lifecycle and authority abort into the sink before the next step", async () => {
    const h = host()
    let observed!: AbortSignal
    let releases = 0
    let observedReady!: () => void
    const ready = new Promise<void>((resolve) => {
      observedReady = resolve
    })
    let authority!: AbortController
    let admissionEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      admissionEntered = resolve
    })
    registerComputerEvalBinding(
      h,
      runtime(async (signal) => {
        observed = signal
        observedReady()
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener("abort", () => resolve(), { once: true })
        })
        throw signal.reason
      }),
      () => HOST_CONTEXT,
      () => true,
      async () => {
        authority = new AbortController()
        admissionEntered()
        return {
          signal: authority.signal,
          release: () => {
            releases += 1
          },
        }
      },
    )
    const pending = bindingOf(h).dispatch({}, scope().value)
    await entered
    await ready
    authority.abort(new Error("stop latch"))
    await expect(pending).rejects.toThrow("stop latch")
    expect(observed.aborted).toBe(true)
    expect(releases).toBe(1)
  })

  test("propagates a lifecycle abort to the sink before it can continue", async () => {
    const h = host()
    let observed!: AbortSignal
    let releases = 0
    let observedReady!: () => void
    const ready = new Promise<void>((resolve) => {
      observedReady = resolve
    })
    const current = scope()
    registerComputerEvalBinding(
      h,
      runtime(async (signal) => {
        observed = signal
        observedReady()
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener("abort", () => resolve(), { once: true })
        })
        throw signal.reason
      }),
      () => HOST_CONTEXT,
      () => true,
      async () => ({
        release: () => {
          releases += 1
        },
      }),
    )
    const pending = bindingOf(h).dispatch({}, current.value)
    await ready
    current.lifecycle.context.abort(new Error("context ended"))
    await expect(pending).rejects.toThrow("context ended")
    expect(observed.aborted).toBe(true)
    expect(releases).toBe(1)
  })

  test("fails closed when the trusted service is unavailable", async () => {
    const h = host()
    registerComputerEvalBinding(
      h,
      runtime(async () => ({ ok: true })),
      () => HOST_CONTEXT,
      () => true,
      undefined,
    )
    await expect(bindingOf(h).dispatch({}, scope().value)).rejects.toThrow("admission is unavailable")
  })
})
