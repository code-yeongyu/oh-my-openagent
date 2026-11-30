/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { emptyState, type DesiredStatus, type PartResult, type WatcherState } from "./queue.ts"
import { createWatcher, type RunProgress, type RunTarget, type WatcherPorts } from "./watcher.ts"

const sha = (n: number) => n.toString(16).padStart(40, "a")
const key = (target: RunTarget) => `${target.sha}#${target.part}`

function createWorld(options: { readonly boxes?: number; readonly parts?: number } = {}) {
  const parts = options.parts ?? 1
  const world = {
    now: 0,
    dev: [sha(1)],
    requests: [] as string[],
    stored: emptyState(parts) as WatcherState,
    runs: new Map<string, { progress: RunProgress["kind"]; result: PartResult }>(),
    posted: [] as DesiredStatus[],
    idled: [] as string[],
    stopped: [] as string[],
    faults: { start: 0, post: 0, poll: 0, publish: 0 },
    fleetRunning: 0,
    logs: [] as string[],
  }
  const result = (failedSteps: readonly string[] = []): PartResult => ({ failedSteps, stepCount: 10, summary: "steps" })
  const ports: WatcherPorts = {
    clock: { now: () => world.now },
    heads: {
      async landedSince(lastSeen) {
        const head = world.dev.at(-1) ?? ""
        const from = lastSeen === null ? world.dev.length - 1 : world.dev.indexOf(lastSeen) + 1
        return { head, landed: world.dev.slice(from) }
      },
      async takeRequests() {
        return [...world.requests]
      },
      async ackRequests() {
        world.requests = []
      },
    },
    boxes: {
      async start(_box, target) {
        if (world.faults.start > 0) {
          world.faults.start -= 1
          throw new Error("injected start failure")
        }
        world.runs.set(key(target), { progress: "running", result: result() })
      },
      async poll(_box, target) {
        if (world.faults.poll > 0) {
          world.faults.poll -= 1
          throw new Error("injected poll failure")
        }
        return { kind: world.runs.get(key(target))?.progress ?? "lost" }
      },
      async collect(_box, target) {
        return world.runs.get(key(target))?.result ?? result()
      },
      async stop(_box, target) {
        world.stopped.push(key(target))
      },
      async idle(box) {
        world.idled.push(box)
      },
    },
    statuses: {
      async post(status) {
        if (world.faults.post > 0) {
          world.faults.post -= 1
          throw new Error("injected post failure")
        }
        world.posted.push(status)
      },
    },
    logs: {
      async publish(head) {
        if (world.faults.publish > 0) {
          world.faults.publish -= 1
          throw new Error("injected publish failure")
        }
        return `https://gist.example/${head.slice(0, 6)}`
      },
    },
    store: {
      load: async () => world.stored,
      save: async (state) => {
        world.stored = state
      },
    },
    fleet: { runningBoxes: async () => world.fleetRunning },
    log: (line) => world.logs.push(line),
  }
  const boxNames = Array.from({ length: options.boxes ?? 4 }, (_, index) => `box-${index + 1}`)
  const start = () =>
    createWatcher(ports, { boxNames, parts, runTimeoutMs: 60_000, busyFleetRunning: 90, busyFleetBoxes: parts })
  const finish = (head: string, part = 1, failed: readonly string[] = []) =>
    world.runs.set(`${head}#${part}`, { progress: "done", result: result(failed) })
  const last = (head: string) => world.posted.filter((status) => status.sha === head).at(-1)
  return { world, start, finish, last }
}

describe("dev post-merge watcher", () => {
  test("#given two merges between ticks #when the newest finishes #then only it runs and the older head takes its verdict", async () => {
    const { world, start, finish, last } = createWorld()
    const watcher = start()
    await watcher.tick()
    finish(sha(1))
    await watcher.tick()
    world.dev.push(sha(2), sha(3))
    await watcher.tick()
    expect((await watcher.state()).running.map((run) => run.sha)).toEqual([sha(3)])
    expect(last(sha(2))).toMatchObject({
      state: "pending",
      description: `superseded: covered by the run of ${sha(3).slice(0, 10)}`,
    })
    finish(sha(3), 1, ["lint", "knip"])
    await watcher.tick()

    expect(last(sha(1))).toMatchObject({ state: "success", targetUrl: `https://gist.example/${sha(1).slice(0, 6)}` })
    expect(last(sha(3))).toMatchObject({ state: "failure", description: "2/10 failed: lint, knip" })
    expect(last(sha(2))).toMatchObject({
      state: "failure",
      description: `covered by ${sha(3).slice(0, 10)}: 2/10 failed: lint, knip`,
      targetUrl: `https://gist.example/${sha(3).slice(0, 6)}`,
    })
    expect(world.idled).toEqual(["box-1", "box-1"])
  })

  test("#given a head split into three parts #when parts finish one by one #then it settles only after the last, merging failures", async () => {
    const { world, start, finish, last } = createWorld({ boxes: 3, parts: 3 })
    const watcher = start()
    await watcher.tick()
    expect((await watcher.state()).running.map((run) => run.part)).toEqual([1, 2, 3])
    finish(sha(1), 1)
    finish(sha(1), 3, ["senpi compatibility tests"])
    await watcher.tick()
    expect(last(sha(1))).toMatchObject({ state: "pending", description: "running: 2/3 parts done" })
    expect(world.idled).toEqual(["box-1", "box-3"])
    finish(sha(1), 2)
    await watcher.tick()
    expect(last(sha(1))).toMatchObject({ state: "failure", description: "1/30 failed: senpi compatibility tests" })
  })

  test("#given merges landing faster than boxes free up #when ticking #then a started head finishes, unstarted ones are covered and none is left without a status", async () => {
    const { world, start, finish, last } = createWorld({ boxes: 1 })
    const watcher = start()
    await watcher.tick()
    world.dev.push(sha(2), sha(3))
    await watcher.tick()
    world.dev.push(sha(4))
    await watcher.tick()
    expect((await watcher.state()).running.map((run) => run.sha)).toEqual([sha(1)])
    expect((await watcher.state()).queue.map((work) => work.sha)).toEqual([sha(4)])

    finish(sha(1))
    await watcher.tick()
    finish(sha(4))
    await watcher.tick()

    expect([1, 2, 3, 4].map((n) => last(sha(n))?.state)).toEqual(["success", "success", "success", "success"])
    expect(last(sha(2))?.description).toBe(`covered by ${sha(4).slice(0, 10)}: 10 Linux steps passed`)
    expect(world.stored.covered).toEqual({})
  })

  test("#given a requested head older than the newest #when merges land #then it still runs its own parts", async () => {
    const { world, start, finish, last } = createWorld({ boxes: 1 })
    const watcher = start()
    await watcher.tick()
    world.requests = [sha(9)]
    world.dev.push(sha(2))
    await watcher.tick()
    expect((await watcher.state()).queue.map((work) => work.sha).sort()).toEqual([sha(2), sha(9)].sort())
    for (const head of [sha(1), sha(2), sha(9)]) {
      finish(head)
      await watcher.tick()
    }
    expect(last(sha(2))?.state).toBe("success")
    expect(last(sha(9))).toMatchObject({ state: "success", description: "10 Linux steps passed" })
  })

  test("#given a restart while one part runs and one waits #when a new watcher loads the saved state #then both finish", async () => {
    const { world, start, finish, last } = createWorld({ boxes: 1 })
    await start().tick()
    world.dev.push(sha(2))
    await start().tick()
    expect(world.stored.queue).toEqual([{ sha: sha(2), part: 1 }])

    const restarted = start()
    finish(sha(1))
    await restarted.tick()
    finish(sha(2))
    await start().tick()

    expect(last(sha(1))?.state).toBe("success")
    expect(last(sha(2))?.state).toBe("success")
  })

  test("#given injected start, poll and status faults #when ticking on #then every head is retried until it reports", async () => {
    const { world, start, finish, last } = createWorld()
    world.faults = { start: 1, post: 2, poll: 1, publish: 0 }
    const watcher = start()
    await watcher.tick()
    expect(world.stored.queue).toEqual([{ sha: sha(1), part: 1 }])
    await watcher.tick()
    finish(sha(1))
    await watcher.tick()
    await watcher.tick()

    expect(last(sha(1))?.state).toBe("success")
    expect(world.logs.some((line) => line.includes("injected start failure"))).toBe(true)
  })

  test("#given a part whose box lost it #when polled #then that part runs again", async () => {
    const { world, start, finish, last } = createWorld()
    const watcher = start()
    await watcher.tick()
    world.runs.set(`${sha(1)}#1`, { progress: "lost", result: { failedSteps: [], stepCount: 1, summary: "" } })
    await watcher.tick()
    expect((await watcher.state()).running.map((run) => run.sha)).toEqual([sha(1)])
    finish(sha(1))
    await watcher.tick()
    expect(last(sha(1))?.state).toBe("success")
  })

  test("#given a part past the timeout on the virtual clock #when polled #then every part of its head stops and the head errors", async () => {
    const { world, start, last } = createWorld({ boxes: 3, parts: 3 })
    const watcher = start()
    await watcher.tick()
    world.now = 60_001
    await watcher.tick()
    expect(world.stopped.sort()).toEqual([`${sha(1)}#1`, `${sha(1)}#2`, `${sha(1)}#3`])
    expect(last(sha(1))).toMatchObject({ state: "error", description: "part 1 timed out after 1 min" })
    expect((await watcher.state()).running).toEqual([])
  })

  test("#given a requested probe commit #when ticking #then it runs like a landed head and the request is consumed", async () => {
    const { world, start, finish, last } = createWorld()
    const watcher = start()
    await watcher.tick()
    world.requests = [sha(99)]
    await watcher.tick()
    expect(world.requests).toEqual([])
    finish(sha(99), 1, ["deliberate red"])
    await watcher.tick()
    expect(last(sha(99))).toMatchObject({ state: "failure", description: "1/10 failed: deliberate red" })
  })

  test("#given publishing the summary keeps failing for a whole tick #when a later tick runs #then the head still settles and reports", async () => {
    const { world, start, finish, last } = createWorld()
    const watcher = start()
    await watcher.tick()
    world.faults.publish = 2
    finish(sha(1))
    await watcher.tick()
    expect(last(sha(1))?.state).toBe("pending")
    expect(world.runs.size).toBe(1)
    await watcher.tick()
    expect(last(sha(1))).toMatchObject({ state: "success", targetUrl: `https://gist.example/${sha(1).slice(0, 6)}` })
  })

  // r3 LEAD ruling for the account's 100-running cap: at 90+ fleet boxes the watcher runs only `busyFleetBoxes`.
  test("#given a busy fleet #when parts are queued #then only the reduced box count runs, and full capacity returns once it eases", async () => {
    const { world, start } = createWorld({ boxes: 4, parts: 1 })
    world.requests = [sha(2), sha(3), sha(4)]
    world.fleetRunning = 95
    const watcher = start()
    await watcher.tick()
    expect((await watcher.state()).running.map((run) => run.box)).toEqual(["box-1"])
    expect((await watcher.state()).queue).toHaveLength(3)
    world.fleetRunning = 40
    await watcher.tick()
    expect((await watcher.state()).running.map((run) => run.box)).toEqual(["box-1", "box-2", "box-3", "box-4"])
    expect(world.logs.filter((line) => line.startsWith("fleet runs"))).toEqual([
      "fleet runs 95 boxes: capacity 1 box(es) (threshold 90)",
      "fleet runs 40 boxes: capacity 4 box(es) (threshold 90)",
    ])
  })
})
