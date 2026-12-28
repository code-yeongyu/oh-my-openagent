import { afterEach, expect, spyOn, test } from "bun:test"

import { awaitWithinTestBudget, useTestTimeout } from "../../../../../test-support/test-deadline"
import { LOCAL_DEBOUNCE_MS } from "./engine"
import { type Device, GIT_TEST_TIMEOUT, makeDevice } from "./engine-harness.test-support"
import { FakeSyncServer } from "./fake-server.test-support"

const devices: Device[] = []
afterEach(async () => {
  for (const d of devices.splice(0)) {
    await d.engine.stop()
    await d.dispose()
  }
}, GIT_TEST_TIMEOUT)

async function started() {
  const server = new FakeSyncServer()
  const a = await makeDevice(server, "a")
  const b = await makeDevice(server, "b")
  devices.push(a, b)
  return { server, a, b }
}

test(
  "startup runs a cycle, and an advertised head beyond the applied cursor triggers the next",
  async () => {
    const { a, b } = await started()
    await a.write("x.md", "x\n")
    await a.engine.runCycle()
    const startup = b.engine.nextCycle()
    b.engine.start()
    await startup
    expect(await b.read("x.md")).toBe("x\n")
    const triggered = b.engine.nextCycle()
    await a.write("y.md", "y\n")
    await a.engine.runCycle()
    await triggered
    expect(await b.read("y.md")).toBe("y\n")
    const state = await b.engine.state()
    expect([state.eventHead, state.applied]).toEqual([2, 2])
  },
  GIT_TEST_TIMEOUT,
)

test("#given a peer edit while sync is stopped #when the same engine restarts #then its first cycle applies the edit", async () => {
  const { a, b } = await started()
  const startup = b.engine.nextCycle()
  b.engine.start()
  await awaitWithinTestBudget(startup, "initial sync")
  await b.engine.stop()

  await a.write("peer.md", "from a\n")
  await a.engine.runCycle()
  const restarted = b.engine.nextCycle()
  b.engine.start()
  await awaitWithinTestBudget(restarted, "sync after restart")

  expect(await b.read("peer.md")).toBe("from a\n")
})

test(
  "an advertised head is a trigger only: it never moves the applied cursor",
  async () => {
    const { server, a, b } = await started()
    b.engine.start()
    await b.engine.nextCycle()
    b.verifier.failing.set(1, "signature")
    const triggered = b.engine.nextCycle()
    await a.write("x.md", "x\n")
    await a.engine.runCycle()
    await triggered
    expect(server.head).toBe(1)
    expect(await b.engine.state()).toMatchObject({ eventHead: 1, applied: 0, refused: 1 })
  },
  GIT_TEST_TIMEOUT,
)

test(
  "while the stream is down the engine polls every 10 s, and stops polling once it reconnects",
  async () => {
    const { server, a, b } = await started()
    b.engine.start()
    await b.engine.nextCycle()
    server.disconnect()
    await a.write("x.md", "x\n")
    await a.engine.runCycle()
    expect(await b.read("x.md")).toBeNull()
    const polled = b.engine.nextCycle()
    b.clock.advance(9_999)
    expect(b.engine.cyclesRun).toBe(1)
    b.clock.advance(1)
    await polled
    expect(await b.read("x.md")).toBe("x\n")
  },
  GIT_TEST_TIMEOUT,
)

test(
  "a local commit starts a cycle after the debounce, once for a burst",
  async () => {
    const { a, b } = await started()
    a.engine.start()
    await a.engine.nextCycle()
    await a.write("x.md", "x\n")
    a.engine.notifyLocalCommit()
    a.clock.advance(LOCAL_DEBOUNCE_MS / 2)
    await a.write("y.md", "y\n")
    a.engine.notifyLocalCommit()
    a.clock.advance(LOCAL_DEBOUNCE_MS - 1)
    expect(a.engine.cyclesRun).toBe(1)
    const pushed = a.engine.nextCycle()
    a.clock.advance(1)
    await pushed
    expect(a.engine.cyclesRun).toBe(2)
    await b.engine.runCycle()
    expect([await b.read("x.md"), await b.read("y.md")]).toEqual(["x\n", "y\n"])
  },
  GIT_TEST_TIMEOUT,
)

for (const { name, stop } of [
  { name: "reruns when not stopped", stop: false },
  { name: "does not rerun once stopped", stop: true },
])
  test(
    `a local commit queued during a successful cycle ${name} (omo #11057)`,
    async () => {
      // given: hold a successful push after its capture, with no stream or poll subscribed
      const { server, a, b } = await started()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      server.beforeNextAppend = async () => {
        entered.resolve()
        await release.promise
      }
      await a.write("first.md", "first\n")
      const first = a.engine.runCycle()
      let stopped: Promise<void> | null = null
      try {
        await entered.promise

        // when: another local commit requests a cycle while the first push is in flight
        await a.write("later.md", "later\n")
        await a.repo.commit(["later.md"], "local edit during sync")
        a.engine.notifyLocalCommit()
        a.clock.advance(LOCAL_DEBOUNCE_MS)
        if (stop) stopped = a.engine.stop()
      } finally {
        release.resolve()
      }
      expect((await first).pushed).toBe(true)

      // then: the queued cycle pushes the later commit without another trigger, unless stopped
      if (stopped !== null) {
        await stopped
        expect(a.engine.cyclesRun).toBe(1)
        expect(server.head).toBe(1)
      } else {
        const completion = Promise.withResolvers<void>()
        const deadline = setTimeout(
          () => completion.reject(new Error("queued successful cycle did not rerun")),
          GIT_TEST_TIMEOUT,
        )
        try {
          await Promise.race([a.engine.nextCycle(), completion.promise])
        } finally {
          clearTimeout(deadline)
        }
        expect(a.engine.cyclesRun).toBe(2)
        expect(server.head).toBe(2)
        await b.engine.runCycle()
        expect(await b.read("later.md")).toBe("later\n")
      }
    },
    GIT_TEST_TIMEOUT * 2,
  )

test(
  "a stream-connected device's own pushed head echoed back during its cycle starts no extra cycle (omo #11057)",
  async () => {
    // given: a started device subscribed to the stream; the server echoes every append to every listener, the pusher too
    const { a } = await started()
    a.engine.start()
    await a.engine.nextCycle()
    expect(a.engine.cyclesRun).toBe(1)

    // when: a local commit is pushed by the debounced cycle
    await a.write("x.md", "x\n")
    const pushed = a.engine.nextCycle()
    a.engine.notifyLocalCommit()
    a.clock.advance(LOCAL_DEBOUNCE_MS)
    expect((await pushed).pushed).toBe(true)

    // then: the echo of its own head, already applied by that cycle, queues nothing; stop() drains any cycle that did start
    await a.engine.stop()
    expect(a.engine.cyclesRun).toBe(2)
  },
  GIT_TEST_TIMEOUT,
)

test(
  "#given a device held inside its cycle after its receive #when another device appends and the stream advertises the new head #then the held cycle reruns exactly once and the rerun applies the new file (omo #11778)",
  async () => {
    useTestTimeout(GIT_TEST_TIMEOUT * 2)
    // given: B started and synced with A's first file
    const { server, a, b } = await started()
    await a.write("x.md", "x\n")
    await a.engine.runCycle()
    const startup = b.engine.nextCycle()
    b.engine.start()
    await startup
    expect(await b.read("x.md")).toBe("x\n")
    const cyclesBefore = b.engine.cyclesRun

    // B's next cycle is held at its local capture: its receive already pulled head 1, and it has not applied yet
    const entered = Promise.withResolvers<null>()
    const release = Promise.withResolvers<null>()
    const original = b.store.capture.bind(b.store)
    let gated = false
    const capture = spyOn(b.store, "capture").mockImplementation(async (key, text) => {
      if (!gated) {
        gated = true
        entered.resolve(null)
        await release.promise
      }
      return original(key, text)
    })
    const held = b.engine.runCycle()
    try {
      await awaitWithinTestBudget(entered.promise, "B's cycle reaching its capture")

      // when: A appends y.md; the server advertises head 2 on B's stream while B's cycle is still held
      await a.write("y.md", "y\n")
      await a.engine.runCycle()
      expect(server.head).toBe(2)
    } finally {
      release.resolve(null)
    }

    // then: the held cycle applied nothing (it pulled before A's append), so the advertised head reruns it once.
    // The rerun starts as the held cycle settles, so it is taken before anything else is awaited.
    const heldReport = await held
    const rerunCycle = b.engine.nextCycle()
    expect(heldReport.applied).toBe(0)
    const rerun = await awaitWithinTestBudget(rerunCycle, "B's rerun after the mid-cycle advertised head")
    expect(rerun.applied).toBe(1)
    expect(await b.read("y.md")).toBe("y\n")
    await b.engine.stop()
    expect(b.engine.cyclesRun).toBe(cyclesBefore + 2)
    expect(await b.engine.state()).toMatchObject({ eventHead: 2, applied: 2 })
    capture.mockRestore()
  },
  GIT_TEST_TIMEOUT * 2,
)

test(
  "a cycle that fails settles nextCycle() with that failure, and a request queued while it ran still gets its cycle (omo #10637)",
  async () => {
    const { b } = await started()
    await b.restart()
    const failure = new Error("store unavailable")
    let loads = 0
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let rerunStarted = (): void => undefined
    const rerun = new Promise<void>((resolve) => {
      rerunStarted = resolve
    })
    const load = spyOn(b.store, "load").mockImplementation(async () => {
      loads += 1
      if (loads === 1) await gate
      else rerunStarted()
      throw failure
    })
    const waiter = b.engine.nextCycle().then(
      () => null,
      (error: unknown) => error,
    )
    const first = b.engine.runCycle().then(
      () => null,
      (error: unknown) => error,
    )
    b.engine.notifyLocalCommit()
    b.clock.advance(LOCAL_DEBOUNCE_MS)
    release()

    expect(await first).toBe(failure)
    expect(await waiter).toBe(failure)
    const rerunWithin = await Promise.race([
      rerun.then(() => "ran"),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("the queued request never got a cycle within 5 s"), 5_000),
      ),
    ])
    expect(rerunWithin).toBe("ran")
    load.mockRestore()
  },
  GIT_TEST_TIMEOUT,
)

test(
  "a request queued during a failing cycle never starts a cycle after stop() returns (omo #10637 review of #10971, HIGH)",
  async () => {
    const { b } = await started()
    await b.restart()
    let loads = 0
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const load = spyOn(b.store, "load").mockImplementation(async () => {
      loads += 1
      if (loads === 1) await gate
      throw new Error("store unavailable")
    })
    const first = b.engine.runCycle().then(
      () => null,
      (error: unknown) => error,
    )
    b.engine.notifyLocalCommit()
    b.clock.advance(LOCAL_DEBOUNCE_MS)

    const stopped = b.engine.stop()
    release()
    await stopped
    const loadsAtStop = loads
    await first

    expect(loadsAtStop).toBe(1)
    expect(loads).toBe(1)
    load.mockRestore()
  },
  GIT_TEST_TIMEOUT,
)

// #12280 R-A9: `sync.state.changed` (a rotation became pending) starts a cycle that settles the freeze.
test(
  "#given a started engine #when the stream announces a state change #then one cycle runs and settles the freeze",
  async () => {
    const server = new FakeSyncServer()
    let settles = 0
    const a = await makeDevice(server, "a", undefined, {
      freeze: {
        settle: async () => {
          settles += 1
          return { kind: "clear" }
        },
      },
    })
    devices.push(a)
    const startup = a.engine.nextCycle()
    a.engine.start()
    await startup
    const afterStartup = settles
    const next = a.engine.nextCycle()
    server.stateChanged()
    await next
    expect(settles).toBe(afterStartup + 1)
  },
  GIT_TEST_TIMEOUT,
)
