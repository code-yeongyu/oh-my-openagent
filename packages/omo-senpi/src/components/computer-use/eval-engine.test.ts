import { describe, expect, test } from "bun:test"
import type { ChildEngine, LaunchOptions } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { createComputerEvalRuntime } from "./eval-engine"

const displays = { action: "call", chain: [{ method: "displays" }] }
const never = new AbortController().signal

/** Engines that answer every read. `hold` keeps the next starts or requests open until their signal aborts. */
function engines() {
  const starts: LaunchOptions[] = []
  const running = new Set<number>()
  const ends: (() => Promise<void>)[] = []
  const hold = { start: false, request: false }
  let onHeld = () => {}
  const aborted = (signal: AbortSignal | undefined) =>
    new Promise<never>((_, reject) => {
      const stop = () => reject(Object.assign(new Error("cancelled"), { code: "COMPUTER_CANCELLED" }))
      if (signal?.aborted) return stop()
      signal?.addEventListener("abort", stop, { once: true })
      onHeld()
    })
  async function launch(options: LaunchOptions): Promise<ChildEngine> {
    starts.push(options)
    if (hold.start) await aborted(options.signal)
    const pid = starts.length
    running.add(pid)
    const exited = Promise.withResolvers<void>()
    const end = () => {
      running.delete(pid)
      exited.resolve()
      return exited.promise
    }
    ends.push(end)
    return {
      backend: "child",
      pid,
      exited: exited.promise,
      request: async (_step, signal) => (hold.request ? aborted(signal) : []),
      close: async () => end(),
    }
  }
  return {
    starts,
    running,
    ends,
    hold,
    launch,
    held: () => new Promise<void>((resolve) => (onHeld = resolve)),
  }
}

const settings = resolveComputerSettings({ enginePath: "/engine", showCursor: false, intervention: "pause" })

describe("computer eval engine", () => {
  test("nothing starts before the first call, and calls share one engine", async () => {
    const fake = engines()
    const runtime = createComputerEvalRuntime(settings, fake.launch)
    expect(runtime.enginePid()).toBeUndefined()
    expect(fake.starts).toHaveLength(0)
    const answers = await Promise.all([1, 2].map((id) => runtime.dispatch(String(id), displays, never)))
    expect(answers).toMatchObject([{ toolCallId: "1", value: [] }, { toolCallId: "2" }])
    expect(fake.starts).toMatchObject([
      { command: "/engine", stopPath: {}, session: { showCursor: false, intervention: "pause" } },
    ])
  })

  test("a missing engine is an answer the kernel can read", async () => {
    const runtime = createComputerEvalRuntime(resolveComputerSettings({}))
    expect(await runtime.dispatch("k", displays, never)).toMatchObject({
      value: null,
      auditIds: [],
      failure: { code: "COMPUTER_ENGINE_UNAVAILABLE" },
    })
  })

  test("closing cancels the running call, ends the engine, and the next call starts another", async () => {
    const fake = engines()
    const runtime = createComputerEvalRuntime(settings, fake.launch)
    await runtime.dispatch("first", displays, never)
    fake.hold.request = true
    const held = fake.held()
    const call = runtime.dispatch("held", displays, never)
    await held
    await runtime.close()
    expect(await call).toMatchObject({ failure: { code: "COMPUTER_CANCELLED" } })
    expect(fake.running.size).toBe(0)
    fake.hold.request = false
    expect(await runtime.dispatch("next", displays, never)).toMatchObject({ value: [] })
    expect(fake.starts).toHaveLength(2)
  })

  test("a call cancelled while it starts the engine leaves none, and one that waited starts its own", async () => {
    const fake = engines()
    const runtime = createComputerEvalRuntime(settings, fake.launch)
    fake.hold.start = true
    const cell = new AbortController()
    const held = fake.held()
    const owner = runtime.dispatch("owner", displays, cell.signal)
    await held
    const waiting = runtime.dispatch("waiting", displays, never)
    fake.hold.start = false
    cell.abort()
    expect(await owner).toMatchObject({ failure: { code: "COMPUTER_CANCELLED" } })
    expect(await waiting).toMatchObject({ value: [] })
    expect(fake.starts).toHaveLength(2)
    expect(fake.running).toEqual(new Set([2]))
  })

  test("an engine that exited is replaced", async () => {
    const fake = engines()
    const runtime = createComputerEvalRuntime(settings, fake.launch)
    await runtime.dispatch("first", displays, never)
    await fake.ends[0]?.()
    await runtime.dispatch("second", displays, never)
    expect(runtime.enginePid()).toBe(2)
  })
})
