import { type ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"

import { describe, expect, test } from "bun:test"

import { awaitProbeParent, type PhaseDeadline } from "./windows-console-probe-phases"

// The Windows console probe (#11028) runs only on win32; its phase bookkeeping is platform-neutral, so these cases
// drive it against a real child that exits when its stdin closes, with deadlines the test fires by hand.

const STEP_MS = 60_000

function stdinBoundParent(): ChildProcess {
  return spawn(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"], {
    stdio: ["pipe", "ignore", "ignore"],
  })
}

function manualDeadlines(): { readonly deadline: PhaseDeadline; readonly elapseAllArmed: () => void } {
  const armed: AbortController[] = []
  return {
    deadline: () => {
      const controller = new AbortController()
      armed.push(controller)
      return controller.signal
    },
    elapseAllArmed: () => {
      for (const controller of armed) controller.abort(new Error("step budget elapsed"))
    },
  }
}

describe("windows console probe phases", () => {
  test("#given a parent whose start-up used the whole step budget #when it reports ready and closes on stop #then the case succeeds", async () => {
    // given
    const parent = stdinBoundParent()
    const exited = once(parent, "exit")
    const { deadline, elapseAllArmed } = manualDeadlines()
    const reported = Promise.withResolvers<void>()

    // when
    const outcome = awaitProbeParent({
      parent,
      mode: "visible-control",
      stepTimeoutMs: STEP_MS,
      deadline,
      ready: () => reported.promise,
      inspect: () => "inspected",
      stop: () => parent.stdin?.end(),
      exitDetail: () => "no error detail",
    })
    elapseAllArmed()
    reported.resolve()

    // then
    expect(await outcome).toEqual({ inspected: "inspected", exitCode: 0 })
    await exited
  })

  test("#given a parent that never reports ready #when the ready budget runs out #then the failure names the ready phase, not close", async () => {
    // given
    const parent = stdinBoundParent()
    const exited = once(parent, "exit")
    const { deadline, elapseAllArmed } = manualDeadlines()

    // when
    const outcome = awaitProbeParent({
      parent,
      mode: "hidden-fixed",
      stepTimeoutMs: STEP_MS,
      deadline,
      ready: (signal) =>
        new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        }),
      inspect: () => "inspected",
      stop: () => parent.stdin?.end(),
      exitDetail: () => "no error detail",
    })
    elapseAllArmed()

    // then
    await expect(outcome).rejects.toThrow("phase 'ready' (hidden-fixed)")
    await exited
  })

  test("#given a parent that ignores the stop request #when the close budget runs out #then the failure names the close phase and the parent pid", async () => {
    // given
    const parent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore" })
    const exited = once(parent, "exit")
    const { deadline, elapseAllArmed } = manualDeadlines()
    const stopRequested = Promise.withResolvers<void>()

    // when
    const outcome = awaitProbeParent({
      parent,
      mode: "visible-control",
      stepTimeoutMs: STEP_MS,
      deadline,
      ready: async () => {},
      inspect: () => "inspected",
      stop: () => stopRequested.resolve(),
      exitDetail: () => "no error detail",
    })
    await stopRequested.promise
    elapseAllArmed()

    // then
    try {
      await expect(outcome).rejects.toThrow(`phase 'close' (visible-control)`)
      await expect(outcome).rejects.toThrow(`parent pid ${String(parent.pid)}`)
    } finally {
      parent.kill("SIGKILL")
      await exited
    }
  })
})
