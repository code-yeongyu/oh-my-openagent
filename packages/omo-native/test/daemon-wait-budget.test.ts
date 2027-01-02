import { expect, test } from "bun:test"
import { createDaemonCore } from "../bin/lib/sdk-daemon.js"
import { stopHostPort } from "../bin/lib/daemon-stop-port.js"
import { endpoint } from "./daemon-test-support"

const first = endpoint("first.sock")
const second = endpoint("second.sock", { pid: 102 })
const gone = (socket: string) => endpoint(socket, { reachable: false, generations: [] })
const arrived = endpoint("arrived.sock", { pid: 303 })

function stopWithClock(
  run: (verb: string, target: string | undefined, advance: (ms: number) => void) => unknown,
  perHostBudget = false,
) {
  let time = 0
  const advance = (ms: number) => {
    time += ms
  }
  const host = stopHostPort(
    (args: string[]) => {
      const socket = args.includes("--socket") ? args[args.indexOf("--socket") + 1] : undefined
      return { exitCode: 0, stdout: JSON.stringify(run(args[1], socket, advance)) }
    },
    {},
    "private",
  )
  return createDaemonCore({ host, clock: { now: () => time, sleep: advance }, perHostBudget })
}

for (const phase of ["inventory", "stop", "poll", "sweep"]) {
  test(`#given a late ${phase} answer #then the SDK cannot accept it or reset the whole-call deadline`, async () => {
    let listed = false
    const events: string[] = []
    const daemon = stopWithClock((verb, socket, advance) => {
      const stage = socket ? (verb === "stop" ? "stop" : "poll") : listed ? "sweep" : "inventory"
      events.push(stage)
      advance(stage === phase ? 50 - events.length + 1 : 1)
      if (!socket) {
        const row = listed ? gone(first.socket) : first
        listed = true
        return { endpoints: [row] }
      }
      return stage === "stop" ? { action: "draining" } : gone(socket)
    })
    const result = await daemon.stopAll({ drain: true, wait: true, deadline_ms: 50 })
    expect(result).toMatchObject({ kind: "error", error: { code: "timeout" } })
    expect(events.at(-1)).toBe(phase)
    if (phase !== "inventory") {
      expect(result).toMatchObject({
        error: {
          partial: {
            endpoints: [
              { socket: first.socket, outcome: "timeout" },
              ...(phase === "sweep" ? [] : [{ socket: null, outcome: "timeout", reason: "final inventory timed out" }]),
            ],
          },
        },
      })
    }
  })
}

for (const force of [true, false]) {
  test(`#given a stuck stop with force=${force} #then the next host keeps its own CLI budget`, async () => {
    let listed = false
    const daemon = stopWithClock((verb, socket, advance) => {
      if (!socket) {
        const endpoints = listed ? [first, gone(second.socket)] : [first, second]
        listed = true
        return { endpoints }
      }
      if (verb === "status") return gone(socket)
      if (socket === first.socket) advance(51)
      return { action: "stopped_all", stopped: second.generations, unproven: [] }
    }, true)

    const result = await daemon.stopAll({ force, wait: true, deadline_ms: 50 })
    expect(result).toMatchObject({
      kind: "error",
      error: {
        code: "timeout",
        partial: {
          endpoints: [
            { socket: first.socket, outcome: "timeout" },
            { socket: second.socket, outcome: force ? "exited" : "drained" },
          ],
        },
      },
    })
  })
}

test("#given a new live host at the final inventory #then name it without sending it a stop", async () => {
  const stops: string[] = []
  const daemon = stopWithClock((verb, socket) => {
    if (!socket) return { endpoints: stops.length ? [gone(first.socket), second] : [first] }
    if (verb === "status") return gone(socket)
    stops.push(socket)
    return { action: "stopped_all", stopped: first.generations, unproven: [] }
  })
  const result = await daemon.stopAll({ force: true, wait: true })
  expect(result).toMatchObject({
    kind: "error",
    error: {
      partial: {
        endpoints: [
          { socket: first.socket, outcome: "exited" },
          { socket: second.socket, outcome: "refused" },
        ],
      },
    },
  })
  expect(stops).toEqual([first.socket])
})

for (const force of [true, false]) {
  for (const failed of ["refused", "timeout"] as const) {
    test(`#given force=${force} and a ${failed} host #when another host starts #then both are named`, async () => {
      const stops: string[] = []
      const daemon = stopWithClock((verb, socket, advance) => {
        if (!socket) return { endpoints: stops.length ? [first, arrived] : [first] }
        if (verb === "status") return first
        stops.push(socket)
        if (failed === "timeout") advance(51)
        return { action: "refuse", reason: "foreign_live_owner" }
      }, true)

      const result = await daemon.stopAll({ force, wait: true, deadline_ms: 50 })
      const named = { outcome: "refused", reason: "live at final inventory (pid 303); run the stop again" }
      expect(result).toMatchObject({
        kind: "error",
        error: {
          partial: {
            endpoints: [
              { socket: first.socket, outcome: failed },
              { socket: arrived.socket, ...named },
            ],
          },
        },
      })
      expect(stops).toEqual([first.socket])
    })
  }
}

for (const late of [false, true]) {
  test(`#given a refused host #when the final inventory ${late ? "is late" : "is unreadable"} #then both failures are reported`, async () => {
    let stopped = false
    const daemon = stopWithClock((verb, socket, advance) => {
      if (!socket) {
        if (stopped && late) advance(51)
        return { endpoints: stopped && !late ? [null] : [first] }
      }
      if (verb === "status") return first
      stopped = true
      return { action: "refuse", reason: "foreign_live_owner" }
    }, true)
    expect(await daemon.stopAll({ force: true, wait: true, deadline_ms: 50 })).toMatchObject({
      kind: "error",
      error: {
        partial: {
          endpoints: [
            { socket: first.socket, outcome: "refused", reason: "foreign_live_owner" },
            { socket: null, outcome: late ? "timeout" : "refused", summary: expect.stringContaining("inventory") },
          ],
        },
      },
    })
  })
}

test("#given an incomplete final inventory #then prior socket polls cannot certify exit", async () => {
  let stopped = false
  const daemon = stopWithClock((verb, socket) => {
    if (!socket) return { endpoints: stopped ? [null] : [first] }
    if (verb === "status") return gone(socket)
    stopped = true
    return { action: "stopped_all", stopped: first.generations, unproven: [] }
  })
  expect(await daemon.stopAll({ force: true, wait: true })).toMatchObject({
    kind: "error",
    error: { partial: { endpoints: [{ socket: first.socket, outcome: "refused" }] } },
  })
})
