import { expect, test } from "bun:test"
import { createDaemonCore } from "../bin/lib/sdk-daemon.js"
import { stopHostPort } from "../bin/lib/daemon-stop-port.js"
import { endpoint } from "./daemon-test-support"

const first = endpoint("first.sock")
const second = endpoint("second.sock", { pid: 102 })
const gone = (socket: string) => endpoint(socket, { reachable: false, generations: [] })
const inventory = { endpoints: [first, second] }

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
        error: { partial: { endpoints: [{ socket: first.socket, outcome: "timeout" }] } },
      })
    }
  })
}

for (const force of [true, false]) {
  test(`#given a stuck stop with force=${force} #then the next host keeps its own CLI budget`, async () => {
    const daemon = stopWithClock((verb, socket, advance) => {
      if (!socket) return inventory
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
