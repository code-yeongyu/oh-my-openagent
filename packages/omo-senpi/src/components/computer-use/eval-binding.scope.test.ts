import { describe, expect, test } from "bun:test"

import { getComputerEvalBindingHost, registerComputerEvalBinding, type ComputerEvalLoader } from "./eval-binding"
import { bindingOf, HOST_CONTEXT, host, runtime, scope, tracked } from "./eval-binding.test-support"

describe("computer eval binding scope", () => {
  test("getComputerEvalBindingHost ignores nullish and non-object values", () => {
    for (const value of [null, undefined, 0, "host", true]) {
      expect(getComputerEvalBindingHost(value)).toBeUndefined()
    }
  })

  test("composed signal removes every listener after a successful dispatch", async () => {
    const h = host()
    const current = scope()
    const admissionSignal = tracked()
    registerComputerEvalBinding(
      h,
      runtime(async () => ({ ok: true })),
      () => HOST_CONTEXT,
      () => true,
      async () => ({ signal: admissionSignal.signal, release() {} }),
    )
    await expect(bindingOf(h).dispatch({ action: "read" }, current.scope)).resolves.toEqual({ ok: true })
    for (const entry of [...current.tracked, admissionSignal]) {
      expect(entry.counts.added).toBeGreaterThan(0)
      expect(entry.counts.active).toBe(0)
    }
  })

  test("lifecycle kernel reason cancels a pending admission", async () => {
    const h = host()
    const current = scope()
    let resolveAdmission!: (value: unknown) => void
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    registerComputerEvalBinding(
      h,
      runtime(async () => ({ ok: true })),
      () => HOST_CONTEXT,
      () => true,
      () => {
        entered()
        return new Promise((resolve) => {
          resolveAdmission = resolve
        })
      },
    )
    const pending = bindingOf(h).dispatch({}, current.scope)
    await waiting
    current.kernel.controller.abort(new Error("kernel revoked"))
    await expect(pending).rejects.toThrow("kernel revoked")
    resolveAdmission({ release() {} })
  })

  test("lifecycle kernel reason survives a revocation during runtime load", async () => {
    const h = host()
    const current = scope()
    let resolveLoad!: (runtimeValue: Awaited<ReturnType<ComputerEvalLoader["load"]>>) => void
    let started!: () => void
    const loading = new Promise<void>((resolve) => {
      started = resolve
    })
    registerComputerEvalBinding(
      h,
      {
        load: () => {
          started()
          return new Promise((resolve) => {
            resolveLoad = resolve
          })
        },
      },
      () => HOST_CONTEXT,
      () => true,
      async () => ({ release() {} }),
    )
    const pending = bindingOf(h).dispatch({}, current.scope)
    await loading
    current.kernel.controller.abort(new Error("kernel revoked during load"))
    resolveLoad({ dispatch: async () => "unexpected" })
    await expect(pending).rejects.toThrow("kernel revoked during load")
  })

  test("dispatch treats a missing signal or lifecycle signal as a stale scope", async () => {
    const h = host()
    registerComputerEvalBinding(
      h,
      runtime(async () => ({ ok: true })),
      () => HOST_CONTEXT,
      () => true,
      async () => ({ release() {} }),
    )
    const binding = bindingOf(h)
    const current = scope()
    await expect(binding.dispatch({}, { ...current.scope, signal: undefined })).rejects.toThrow("scope is stale")
    await expect(binding.dispatch({}, { ...current.scope, lifecycle: undefined })).rejects.toThrow("scope is stale")
    await expect(
      binding.dispatch(
        {},
        {
          ...current.scope,
          lifecycle: { ...current.scope.lifecycle, kernel: undefined },
        },
      ),
    ).rejects.toThrow("scope is stale")
  })

  test.each(["cell", "turn", "kernel", "session"] as const)(
    "a request that arrives after its %s ended asks for nothing and sends nothing",
    async (ended) => {
      const h = host()
      const asked: string[] = []
      registerComputerEvalBinding(
        h,
        runtime(async () => asked.push("engine")),
        () => HOST_CONTEXT,
        () => true,
        async () => {
          asked.push("admission")
          return { release() {} }
        },
      )
      const stale = scope()
      stale[ended].controller.abort(new Error(`${ended} ended`))
      await expect(bindingOf(h).dispatch({}, stale.scope)).rejects.toThrow(`${ended} ended`)
      expect(asked).toEqual([])
      await bindingOf(h).dispatch({}, scope().scope)
      expect(asked).toEqual(["admission", "engine"])
    },
  )

  test("a rejected late-grant release is handled without an unhandled rejection", async () => {
    const h = host()
    const current = scope()
    let resolveAdmission!: (value: unknown) => void
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    let released!: () => void
    const lateReleased = new Promise<void>((resolve) => {
      released = resolve
    })
    registerComputerEvalBinding(
      h,
      runtime(async () => ({ ok: true })),
      () => HOST_CONTEXT,
      () => true,
      () => {
        entered()
        return new Promise((resolve) => {
          resolveAdmission = resolve
        })
      },
    )
    const failures: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      if (reason instanceof Error && reason.message === "late release failed") failures.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      const pending = bindingOf(h).dispatch({}, current.scope)
      await waiting
      current.kernel.controller.abort(new Error("kernel revoked"))
      await expect(pending).rejects.toThrow("kernel revoked")
      resolveAdmission({
        release: async () => {
          released()
          throw new Error("late release failed")
        },
      })
      await lateReleased
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(failures).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})
