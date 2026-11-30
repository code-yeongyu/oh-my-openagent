import { expect, spyOn, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as resilient from "../../fs/resilient"
import { SyncEngineStoppedError } from "./engine"
import { GIT_TEST_TIMEOUT, makeDevice } from "./engine-harness.test-support"
import { FakeSyncServer } from "./fake-server.test-support"

test("device setup removes its base if copying the source fails", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "omo-sync-setup-fault-"))
  try {
    await expect(
      makeDevice(new FakeSyncServer(), "failed-copy", undefined, { tempRoot, memoryFrom: join(tempRoot, "missing") }),
    ).rejects.toMatchObject({ code: "ENOENT", path: join(tempRoot, "missing") })
    expect(await readdir(tempRoot)).toEqual([])
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

// A caller still driving cycles once the device is gone (a test body that lost a race against its own deadline while
// afterEach disposed it) must not bring the directory back: the hermetic teardown flagged omo-sync-d-* for this.
test(
  "#given a disposed device #when a caller still asks its engine for a cycle #then the cycle is refused and nothing reappears under its directory",
  async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "omo-sync-after-dispose-"))
    try {
      const d = await makeDevice(new FakeSyncServer(), "late", undefined, { tempRoot })
      await d.write("notes/one.md", "one\n")
      await d.engine.runCycle()
      await d.dispose()

      const late = await d.engine.runCycle().then(
        () => "ran",
        (error: unknown) => error,
      )

      expect(await readdir(tempRoot)).toEqual([])
      expect(late).toBeInstanceOf(SyncEngineStoppedError)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  },
)

test(
  "#given a cycle blocked inside a journal write #when the device is disposed #then the cycle settles before the directory is removed",
  async () => {
    const server = new FakeSyncServer()
    const a = await makeDevice(server, "a")
    await a.write("notes/one.md", "one\n")

    const realWriteFile = resilient.writeFile
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => {
      entered = resolve
    })
    let held = false
    const writes = spyOn(resilient, "writeFile").mockImplementation(async (file, data, options) => {
      if (!held && /[/\\]omo-sync[/\\]/.test(String(file))) {
        held = true
        entered()
        await gate
      }
      return realWriteFile(file, data, options)
    })
    // The blocked write is released by the engine being stopped, or, when teardown never stops it, once teardown is done.
    const realStop = a.engine.stop.bind(a.engine)
    const stops = spyOn(a.engine, "stop").mockImplementation(async () => {
      release()
      return realStop()
    })
    const order: string[] = []
    try {
      const cycle = a.engine.runCycle().then(
        () => order.push("cycle settled"),
        () => order.push("cycle settled"),
      )
      await blocked
      await a.dispose().then(() => order.push("disposed"))
      release()
      await cycle
    } finally {
      writes.mockRestore()
      stops.mockRestore()
    }
    expect(order).toEqual(["cycle settled", "disposed"])
  },
  GIT_TEST_TIMEOUT,
)
