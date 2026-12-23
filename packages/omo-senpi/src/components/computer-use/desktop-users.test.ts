import { describe, expect, test } from "bun:test"
import type { ChildEngine } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { type CellLifetimes, DesktopUsers } from "./desktop-users"
import { noConsentFile, neverStopped, notDiagnosed } from "./eval-binding.test-support"
import { createComputerEvalRuntime } from "./eval-engine"

const never = new AbortController().signal

/** One cell's signals, in a kernel of its own. */
function cellOf() {
  const cell = new AbortController()
  const turn = new AbortController()
  const kernel = new AbortController()
  const session = new AbortController()
  const lifetimes: CellLifetimes = {
    cell: cell.signal,
    turn: turn.signal,
    kernel: kernel.signal,
    context: never,
    session: session.signal,
  }
  return { cell, turn, kernel, session, lifetimes }
}

describe("the desktop goes back", () => {
  const click = { action: "call", chain: [{ method: "click", args: ["101", 1, 1] }] }
  const foreground = {
    effect: "unverifiable",
    disposition: { delivery: "delivered_unverified", retry: "unsafe" },
    auditIds: [],
    route: "foreground_hid",
  }

  /** Runs one call that used the foreground in each cell, and counts what the engine is asked to give back. */
  async function using(cells: readonly ReturnType<typeof cellOf>[], routes: readonly string[] = []) {
    let releases = 0
    let calls = 0
    const runtime = createComputerEvalRuntime(
      resolveComputerSettings({ enginePath: "/engine" }),
      {
        model: () => undefined,
        warnUser: () => {},
        log: { warn: () => {} },
        permissions: { getFlag: () => "computer=allow" },
        context: () => undefined,
      },
      async (): Promise<ChildEngine> => ({
        backend: "child",
        pid: 1,
        exited: new Promise(() => {}),
        request: async () => JSON.parse(JSON.stringify({ ...foreground, route: routes[calls++] ?? "foreground_hid" })),
        appInFront: async () => undefined,
        isStopped: async () => false,
        diagnose: notDiagnosed,
        liftStop: neverStopped,
        grantForeground: async () => {},
        userMessage: async () => {},
        releaseDesktop: async () => void (releases += 1),
        close: async () => {},
      }),
      noConsentFile,
    )
    for (const [index, { lifetimes }] of cells.entries()) {
      await runtime.dispatch(String(index), click, never, lifetimes)
    }
    return { runtime, releases: () => releases }
  }

  test.each([
    ["the user interrupts the cell", "cell", "interrupt", 1],
    ["the cell fails or times out", "cell", "cell_error", 1],
    ["the kernel is reset", "kernel", "reset", 1],
    ["the session ends", "session", "session_end", 1],
    ["the cell ran to its end", "cell", "cell_end", 0],
    ["the model takes its next step", "turn", "turn_end", 0],
  ] as const)("when %s: %s, %s", async (_name, signal, reason, times) => {
    const cell = cellOf()
    const { releases } = await using([cell])
    cell[signal].abort(reason)
    expect(releases()).toBe(times)
  })

  test("once, however many ends come together", async () => {
    const cell = cellOf()
    const { releases } = await using([cell])
    for (const signal of [cell.cell, cell.kernel, cell.session]) signal.abort("session_end")
    expect(releases()).toBe(1)
  })

  test("when the last of two kernels ends, and not before", async () => {
    const [js, py] = [cellOf(), cellOf()]
    const { releases } = await using([js, py])
    js.kernel.abort("reset")
    expect(releases()).toBe(0)
    py.cell.abort("interrupt")
    expect(releases()).toBe(1)
  })

  test("when the only kernel that used it ends, whatever another did in the background", async () => {
    const [js, py] = [cellOf(), cellOf()]
    const { releases } = await using([js, py], ["foreground_hid", "background_window"])
    js.kernel.abort("reset")
    expect(releases()).toBe(1)
  })

  test("not while another kernel's call still runs, and then as that call turns out", () => {
    for (const usedForeground of [false, true]) {
      let releases = 0
      const users = new DesktopUsers(() => (releases += 1))
      const [js, py] = [cellOf(), cellOf()]
      users.begin(js.lifetimes)(true)
      const ended = users.begin(py.lifetimes)
      js.kernel.abort("reset")
      expect(releases).toBe(0)
      ended(usedForeground)
      expect(releases).toBe(usedForeground ? 0 : 1)
      py.kernel.abort("reset")
      expect(releases).toBe(1)
    }
  })

  test("at the end of the run although the kernels live on, and their later end takes nothing", async () => {
    const cell = cellOf()
    const { runtime, releases } = await using([cell])
    cell.cell.abort("cell_end")
    await runtime.endWork()
    expect(releases()).toBe(1)
    cell.kernel.abort("reset")
    expect(releases()).toBe(1)
  })

  test("when its cell is interrupted during a call, behind that call and only once", () => {
    let releases = 0
    const users = new DesktopUsers(() => (releases += 1))
    const cell = cellOf()
    const ended = users.begin(cell.lifetimes)
    cell.cell.abort("interrupt")
    expect(releases).toBe(1)
    ended(true)
    cell.kernel.abort("reset")
    expect(releases).toBe(1)
  })
})
