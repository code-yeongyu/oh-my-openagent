import { describe, expect, test } from "bun:test"
import { registerComputerEvalBinding } from "./eval-binding"
import { bindingOf, HOST_CONTEXT, host, runtime, scope } from "./eval-binding.test-support"

describe("trusted eval admission lifecycle", () => {
  test("does not load the runtime before admission", async () => {
    const h = host()
    let loads = 0
    registerComputerEvalBinding(
      h,
      {
        load: async () => {
          loads += 1
          return runtime(async () => ({ ok: true })).load()
        },
      },
      () => HOST_CONTEXT,
      () => true,
      async () => {
        throw new Error("consent required")
      },
    )
    await expect(bindingOf(h).dispatch({}, scope().scope)).rejects.toThrow("consent required")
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
    const call = bindingOf(h).dispatch({}, current.scope)
    await entered
    current.main.controller.abort(new Error("authority revoked"))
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
    const pending = bindingOf(h).dispatch({}, scope().scope)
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
    const pending = bindingOf(h).dispatch({}, current.scope)
    await ready
    current.context.controller.abort(new Error("context ended"))
    await expect(pending).rejects.toThrow("context ended")
    expect(observed.aborted).toBe(true)
    expect(releases).toBe(1)
  })

  test.each([
    { action: "run", code: "return await desktop.windows()" },
    { action: "run" },
    { action: "call", chain: [{ method: "displays" }], code: "return 1" },
  ])("refuses code from the kernel before admission or the runtime %#", async (input) => {
    const h = host()
    let admissions = 0
    let loads = 0
    registerComputerEvalBinding(
      h,
      {
        load: async () => {
          loads += 1
          return runtime(async () => ({ ok: true })).load()
        },
      },
      () => HOST_CONTEXT,
      () => true,
      async () => {
        admissions += 1
        return { release() {} }
      },
    )
    await expect(bindingOf(h).dispatch(input, scope().scope)).rejects.toMatchObject({
      code: "COMPUTER_INVALID_ARGUMENTS",
    })
    expect([admissions, loads]).toEqual([0, 0])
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
    await expect(bindingOf(h).dispatch({}, scope().scope)).rejects.toThrow("admission is unavailable")
  })
})
