import { describe, expect, test } from "bun:test"
import type { StopLift } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { bindingOf, host, scope } from "./eval-binding.test-support"
import { registerComputerEval } from "./eval-registration"
import { hostLifecycleSource } from "./registration-support"

/** One session in one process: its own registration and scope, and a runtime whose close cancels its call. */
function sessionOf(id: string, options: { held?: boolean; loading?: Promise<void> } = {}) {
  const pi = new FakeExtensionAPI()
  const binding = host()
  let closing = new AbortController()
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const registration = registerComputerEval({
    env: {},
    log: { warn: () => {} },
    pi,
    host: binding,
    settings: resolveComputerSettings({}),
    admission: async () => ({ release() {} }),
    lifecycle: hostLifecycleSource(pi),
    async loadRuntime() {
      const actual = await import("./runtime")
      if (options.loading !== undefined) {
        entered()
        await options.loading
      }
      return {
        ...actual,
        createComputerEvalRuntime: () => ({
          async dispatch(callId: string, _input: unknown, cell: AbortSignal) {
            const signal = AbortSignal.any([cell, closing.signal])
            if (options.held === true) {
              entered()
              return new Promise((resolve) => {
                signal.addEventListener("abort", () => resolve({ stopped: true }), { once: true })
              })
            }
            return { call: callId, ok: true }
          },
          contextCompacted() {},
          enginePid: () => undefined,
          async userMessage() {},
          async endWork() {},
          diagnose: async () => ({ problems: [] }),
          liftStop: async (): Promise<StopLift> => "none",
          async close() {
            closing.abort(new Error("Computer use was turned off"))
            closing = new AbortController()
          },
        }),
      }
    },
  })
  const context = {
    cwd: "/work",
    model: undefined,
    sessionManager: { getSessionId: () => id, getSessionDir: () => `/work/${id}` },
  }
  return {
    command: registration.command,
    start: () => pi.dispatch("session_start", { type: "session_start" }, context),
    shutdown: () => pi.dispatch("session_shutdown", { type: "session_shutdown" }, context),
    entered: () => started,
    call: () => bindingOf(binding).dispatch({ action: "capabilities" }, { ...scope().scope, sessionId: id }),
  }
}

describe("a stop of computer use holds for the whole process", () => {
  test("#given a session that still loads its runtime #when another session stops #then its first call is refused", async () => {
    const loading = Promise.withResolvers<void>()
    const first = sessionOf("session-1", { loading: loading.promise })
    const second = sessionOf("session-2")
    try {
      await first.start()
      await second.start()
      const pending = first.call()
      await first.entered()
      await second.command("stop")
      loading.resolve()
      await expect(awaitWithinTestBudget(pending, "the refused call")).rejects.toThrow("Computer use is off")
    } finally {
      await first.command("resume")
    }
  })

  test.each([
    ["stop", "resume"],
    ["off", "on"],
  ])(
    "#given a session that still loads its runtime #when the user says %s and %s #then the call from before stays refused",
    async (end, again) => {
      const loading = Promise.withResolvers<void>()
      const session = sessionOf("session-1", { loading: loading.promise })
      await session.start()
      const pending = session.call()
      await session.entered()
      await session.command(end)
      await session.command(again)
      loading.resolve()
      await expect(awaitWithinTestBudget(pending, "the refused call")).rejects.toThrow("Computer use is off")
    },
  )

  test("#given a call under way in one session #when another session stops #then the call stops and the next call is refused", async () => {
    const first = sessionOf("session-1", { held: true })
    const second = sessionOf("session-2")
    try {
      await first.start()
      await second.start()
      const pending = first.call()
      await first.entered()
      await second.command("stop")
      await expect(awaitWithinTestBudget(pending, "the stopped call")).rejects.toThrow("Computer use is off")
      await expect(first.call()).rejects.toThrow("Computer use is off")
      expect(await first.command("status")).toContain("stopped (/computer resume)")
    } finally {
      await first.command("resume")
    }
  })

  test("#given both sessions stopped #when one session resumes #then both call again", async () => {
    const first = sessionOf("session-1")
    const second = sessionOf("session-2")
    try {
      await first.start()
      await second.start()
      await second.command("stop")
      await expect(first.call()).rejects.toThrow("Computer use is off")
      await expect(second.call()).rejects.toThrow("Computer use is off")
      await first.command("resume")
      await expect(first.call()).resolves.toMatchObject({ ok: true })
      await expect(second.call()).resolves.toMatchObject({ ok: true })
    } finally {
      await first.command("resume")
    }
  })

  test("#given a stopped process #when a session opens #then it starts stopped until resume", async () => {
    const first = sessionOf("session-1")
    const second = sessionOf("session-2")
    try {
      await first.start()
      await second.start()
      await second.command("stop")
      const third = sessionOf("session-3")
      await third.start()
      await expect(third.call()).rejects.toThrow("Computer use is off")
      await first.command("resume")
      await expect(third.call()).resolves.toMatchObject({ ok: true })
    } finally {
      await first.command("resume")
    }
  })

  test("#given a stopped process #when the stopping session ends #then the stop still holds", async () => {
    const first = sessionOf("session-1")
    const second = sessionOf("session-2")
    try {
      await first.start()
      await second.start()
      await second.command("stop")
      await second.shutdown()
      await expect(first.call()).rejects.toThrow("Computer use is off")
      expect(await first.command("status")).toContain("stopped (/computer resume)")
      await first.command("resume")
      await expect(first.call()).resolves.toMatchObject({ ok: true })
    } finally {
      await first.command("resume")
    }
  })
})
