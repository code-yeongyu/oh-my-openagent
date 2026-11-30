import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { DesktopSyncEngineWire } from "./desktopSyncAccount"
import { type HostMemorySyncSidecar, type MemorySyncSelection, selectHostMemorySyncSource } from "./hostSelection"
import { serveWorkerPort } from "./workerPort"

const HOST_KEY = Symbol.for("omo.memory-sync.host-selection.v10")
const hostGlobal = globalThis as typeof globalThis & { [key: symbol]: unknown }

let processSelection: unknown
beforeEach(() => {
  processSelection = hostGlobal[HOST_KEY]
  delete hostGlobal[HOST_KEY]
})
afterEach(() => {
  if (processSelection === undefined) delete hostGlobal[HOST_KEY]
  else hostGlobal[HOST_KEY] = processSelection
})

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

function virtualDeadline(): {
  readonly deadline: (settled: AbortSignal) => Promise<void>
  pass(): void
  released(): boolean
} {
  const bound = deferred<void>()
  let signal: AbortSignal | undefined
  return {
    deadline: (settled) => {
      signal = settled
      return bound.promise
    },
    pass: () => bound.resolve(),
    released: () => signal?.aborted === true,
  }
}

function wire(): DesktopSyncEngineWire & { readonly closed: () => boolean } {
  const lifetime = new AbortController()
  return {
    signal: lifetime.signal,
    close: () => lifetime.abort(),
    onEvent: () => () => {},
    request: async () => ({}),
    closed: () => lifetime.signal.aborted,
  }
}

describe("selectHostMemorySyncSource bootstrap deadline", () => {
  test("#given a declared launch whose sidecar import stalls #when the bootstrap bound passes #then the selection answers unavailable and the claim that lands later is closed", async () => {
    const clock = virtualDeadline()
    const sidecar = deferred<HostMemorySyncSidecar>()
    const host = selectHostMemorySyncSource({
      declared: () => true,
      sidecar: () => sidecar.promise,
      deadline: clock.deadline,
    })

    clock.pass()
    const answer = await host.selection

    expect(answer).toEqual({ kind: "unavailable", reason: "private_channel_unavailable" })
    const late = wire()
    const closed = new Promise<void>((resolve) =>
      late.signal.addEventListener("abort", () => resolve(), { once: true }),
    )
    sidecar.resolve({
      claimInheritedDesktopSync: async (): Promise<MemorySyncSelection> => ({ kind: "desktop", channel: late }),
      serveWorkerPort,
    })
    await closed
    expect(late.closed()).toBe(true)
  })

  test("#given a declared launch whose claim connects within the bound #when the selection settles #then it is the desktop channel, claimed once, and the bound's timer is released", async () => {
    const clock = virtualDeadline()
    const channel = wire()
    let claims = 0
    const host = selectHostMemorySyncSource({
      declared: () => true,
      sidecar: async () => ({
        claimInheritedDesktopSync: async () => {
          claims += 1
          return { kind: "desktop", channel }
        },
        serveWorkerPort,
      }),
      deadline: clock.deadline,
    })

    const answer = await host.selection

    expect(answer.kind).toBe("desktop")
    expect(claims).toBe(1)
    expect(clock.released()).toBe(true)
    expect(channel.closed()).toBe(false)
  })
})
