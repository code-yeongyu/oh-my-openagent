/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { emptyState, type DesiredStatus, type WatcherState } from "./queue.ts"
import { createWatcher, type RunProgress, type RunReport, type WatcherPorts } from "./watcher.ts"

const sha = (n: number) => n.toString(16).padStart(40, "a")

function createWorld(options: { readonly boxes?: number } = {}) {
  const world = {
    now: 0,
    dev: [sha(1)],
    requests: [] as string[],
    stored: emptyState as WatcherState,
    runs: new Map<string, { box: string; progress: RunProgress["kind"]; report: RunReport }>(),
    posted: [] as DesiredStatus[],
    idled: [] as string[],
    stopped: [] as string[],
    faults: { start: 0, post: 0, poll: 0 },
    logs: [] as string[],
  }
  const report = (failedSteps: readonly string[] = []): RunReport => ({ failedSteps, stepCount: 30, summary: "steps" })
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
      async start(box, head) {
        if (world.faults.start > 0) {
          world.faults.start -= 1
          throw new Error("injected start failure")
        }
        world.runs.set(head, { box, progress: "running", report: report() })
      },
      async poll(_box, head) {
        if (world.faults.poll > 0) {
          world.faults.poll -= 1
          throw new Error("injected poll failure")
        }
        return { kind: world.runs.get(head)?.progress ?? "lost" }
      },
      async collect(_box, head) {
        return world.runs.get(head)?.report ?? report()
      },
      async stop(_box, head) {
        world.stopped.push(head)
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
    logs: { publish: async (head) => `https://gist.example/${head.slice(0, 6)}` },
    store: {
      load: async () => world.stored,
      save: async (state) => {
        world.stored = state
      },
    },
    log: (line) => world.logs.push(line),
  }
  const boxNames = Array.from({ length: options.boxes ?? 4 }, (_, index) => `box-${index + 1}`)
  const start = () => createWatcher(ports, { boxNames, runTimeoutMs: 60_000 })
  const finish = (head: string, failed: readonly string[] = []) =>
    world.runs.set(head, { box: world.runs.get(head)?.box ?? "", progress: "done", report: report(failed) })
  const last = (head: string) => world.posted.filter((status) => status.sha === head).at(-1)
  return { world, start, finish, last }
}

describe("dev post-merge watcher", () => {
  test("#given two merges between ticks #when both finish #then each head gets its own final status and the box pauses", async () => {
    const { world, start, finish, last } = createWorld()
    const watcher = start()
    await watcher.tick()
    finish(sha(1))
    await watcher.tick()
    world.dev.push(sha(2), sha(3))
    await watcher.tick()
    expect(last(sha(2))?.description).toBe("running")
    finish(sha(2))
    finish(sha(3), ["lint", "knip"])
    await watcher.tick()

    expect(last(sha(1))).toMatchObject({ state: "success", targetUrl: `https://gist.example/${sha(1).slice(0, 6)}` })
    expect(last(sha(2))?.state).toBe("success")
    expect(last(sha(3))).toMatchObject({ state: "failure", description: "2/30 failed: lint, knip" })
    expect(world.idled).toEqual(["box-1", "box-1", "box-2"])
  })

  test("#given more landed heads than boxes #when ticking #then the extra heads wait queued and none is skipped", async () => {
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
    expect(new Set(world.posted.map((status) => status.sha))).toEqual(new Set([sha(4), sha(5), sha(6)]))
  })

  test("#given a restart while one head runs and one waits #when a new watcher loads the saved state #then both finish", async () => {
    const { world, start, finish, last } = createWorld({ boxes: 1 })
    await start().tick()
    world.dev.push(sha(2))
    await start().tick()
    expect(world.stored.queue).toEqual([sha(2)])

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
    world.faults = { start: 1, post: 2, poll: 1 }
    const watcher = start()
    await watcher.tick()
    expect(world.stored.queue).toEqual([sha(1)])
    await watcher.tick()
    finish(sha(1))
    await watcher.tick()
    await watcher.tick()

    expect(last(sha(1))?.state).toBe("success")
    expect(world.logs.some((line) => line.includes("injected start failure"))).toBe(true)
  })

  test("#given a run whose box lost it #when polled #then the head runs again", async () => {
    const { world, start, finish, last } = createWorld()
    const watcher = start()
    await watcher.tick()
    world.runs.set(sha(1), { box: "box-1", progress: "lost", report: { failedSteps: [], stepCount: 1, summary: "" } })
    await watcher.tick()
    expect((await watcher.state()).running.map((run) => run.sha)).toEqual([sha(1)])
    finish(sha(1))
    await watcher.tick()
    expect(last(sha(1))?.state).toBe("success")
  })

  test("#given a run past the timeout on the virtual clock #when polled #then it is stopped and reported as an error", async () => {
    const { world, start, last } = createWorld()
    const watcher = start()
    await watcher.tick()
    world.now = 60_001
    await watcher.tick()
    expect(world.stopped).toEqual([sha(1)])
    expect(last(sha(1))).toMatchObject({ state: "error", description: "timed out after 1 min" })
  })

  test("#given a requested probe commit #when ticking #then it runs like a landed head and the request is consumed", async () => {
    const { world, start, finish, last } = createWorld()
    const watcher = start()
    await watcher.tick()
    world.requests = [sha(99)]
    await watcher.tick()
    expect(world.requests).toEqual([])
    finish(sha(99), ["deliberate red"])
    await watcher.tick()
    expect(last(sha(99))).toMatchObject({ state: "failure", description: "1/30 failed: deliberate red" })
  })
})
