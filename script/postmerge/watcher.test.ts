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
    log: (line) => world.logs.push(line),
  }
  const boxNames = Array.from({ length: options.boxes ?? 4 }, (_, index) => `box-${index + 1}`)
  const start = () => createWatcher(ports, { boxNames, parts, runTimeoutMs: 60_000 })
  const finish = (head: string, part = 1, failed: readonly string[] = []) =>
    world.runs.set(`${head}#${part}`, { progress: "done", result: result(failed) })
  const last = (head: string) => world.posted.filter((status) => status.sha === head).at(-1)
  return { world, start, finish, last }
}

describe("dev post-merge watcher", () => {
  test("#given two merges between ticks #when both finish #then each head gets its own final status and each box pauses", async () => {
    const { world, start, finish, last } = createWorld()
    const watcher = start()
    await watcher.tick()
    finish(sha(1))
    await watcher.tick()
    world.dev.push(sha(2), sha(3))
    await watcher.tick()
    expect(last(sha(2))?.description).toBe("running: 0/1 parts done")
    finish(sha(2))
    finish(sha(3), 1, ["lint", "knip"])
    await watcher.tick()

    expect(last(sha(1))).toMatchObject({ state: "success", targetUrl: `https://gist.example/${sha(1).slice(0, 6)}` })
    expect(last(sha(2))?.state).toBe("success")
    expect(last(sha(3))).toMatchObject({ state: "failure", description: "2/10 failed: lint, knip" })
    expect(world.idled).toEqual(["box-1", "box-1", "box-2"])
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

  test("#given more landed parts than boxes #when ticking #then the extra parts wait queued and no head is skipped", async () => {
    const { world, start, finish, last } = createWorld({ boxes: 2 })
    world.dev = [sha(1), sha(2), sha(3), sha(4)]
    const watcher = start()
    await watcher.tick()
    world.dev.push(sha(5), sha(6))
    await watcher.tick()
    expect((await watcher.state()).running.map((run) => run.sha)).toEqual([sha(4), sha(5)])
    expect(last(sha(6))).toMatchObject({ state: "pending", description: "queued" })

    finish(sha(4))
    finish(sha(5))
    await watcher.tick()
    finish(sha(6))
    await watcher.tick()

    expect([sha(4), sha(5), sha(6)].map((head) => last(head)?.state)).toEqual(["success", "success", "success"])
    expect(world.stored.finished.map((done) => done.queuedAt)).toEqual([0, 0, 0])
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
})
