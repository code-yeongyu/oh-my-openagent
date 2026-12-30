import { describe, expect, it } from "bun:test"

import { wireHarness } from "./event-bridge.test-harness"
import { TaskRuntimeContext } from "./runtime-context"

const STALE_MESSAGE =
  "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession()."

function staleContext(): object {
  return {
    get cwd(): string {
      throw new Error(STALE_MESSAGE)
    },
  }
}

const holdChange = { pauseSeq: 1, change: "paused", holds: [] }

describe("event-bridge session_hold_changed", () => {
  it("#given a hold change delivered with a ctx retired by session replacement #when it dispatches #then the bridge skips it without throwing", async () => {
    // given
    const changed: unknown[] = []
    const runtime = new TaskRuntimeContext("/repo")
    const { pi, warnings } = wireHarness("parent-session", {
      runPause: {
        restore: async () => {},
        reconciled: async () => {},
        changed: async (_sessionId: string, payload: unknown) => {
          changed.push(payload)
        },
        releaseStale: async () => {},
      },
      captureFrom: (ctx) => runtime.captureFrom(ctx as Parameters<TaskRuntimeContext["captureFrom"]>[0]),
    })

    // when
    const dispatched = pi.dispatch("session_hold_changed", holdChange, staleContext())

    // then
    await expect(dispatched).resolves.toBeDefined()
    expect(changed).toEqual([])
    expect(warnings.map((warning) => warning.message)).toEqual([])
  })

  it("#given a hold change delivered with a live ctx #when it dispatches #then the bridge forwards it to the run-pause bridge", async () => {
    // given
    const changed: unknown[] = []
    const runtime = new TaskRuntimeContext("/repo")
    const { pi } = wireHarness("parent-session", {
      runPause: {
        restore: async () => {},
        reconciled: async () => {},
        changed: async (_sessionId: string, payload: unknown) => {
          changed.push(payload)
        },
        releaseStale: async () => {},
      },
      captureFrom: (ctx) => runtime.captureFrom(ctx as Parameters<TaskRuntimeContext["captureFrom"]>[0]),
    })

    // when
    await pi.dispatch("session_hold_changed", holdChange, { cwd: "/repo" })

    // then
    expect(changed).toEqual([holdChange])
  })
})
