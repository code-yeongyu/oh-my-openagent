import { afterEach, expect, test } from "bun:test"

import { SyncNetworkError } from "./adapters/http-transport"
import { LOCAL_DEBOUNCE_MS } from "./engine"
import { commitAll, type Device, GIT_TEST_TIMEOUT, makeDevice } from "./engine-harness.test-support"
import { FakeSyncServer } from "./fake-server.test-support"

// #15646: a session that writes memory and quits before the local-commit debounce fires must still upload the write.
const devices: Device[] = []
afterEach(async () => {
  for (const d of devices.splice(0)) await d.dispose()
}, GIT_TEST_TIMEOUT)

async function running(log?: (line: string, level?: "info" | "warn") => void) {
  const server = new FakeSyncServer()
  const a = await makeDevice(server, "a", undefined, log === undefined ? {} : { log })
  devices.push(a)
  const first = a.engine.nextCycle()
  a.engine.start()
  await first
  return { server, a }
}

test(
  "#given a commit whose debounce has not fired #when the engine stops with flushLocal #then a final cycle pushes it",
  async () => {
    const { server, a } = await running()
    await a.write("x.md", "x\n")
    await commitAll(a.repo.root, "write x")
    a.engine.notifyLocalCommit()
    await a.engine.stop({ flushLocal: true })
    expect(server.head).toBe(1)
  },
  GIT_TEST_TIMEOUT,
)

test(
  "#given a commit whose HEAD watch never reported #when the engine stops with flushLocal #then HEAD past the last capture still pushes it",
  async () => {
    const { server, a } = await running()
    await a.write("x.md", "x\n")
    await commitAll(a.repo.root, "write x")
    await a.engine.stop({ flushLocal: true })
    expect(server.head).toBe(1)
  },
  GIT_TEST_TIMEOUT,
)

test(
  "#given a commit captured by a cycle whose push failed #when the engine stops with flushLocal #then a final cycle still uploads it",
  async () => {
    const { server, a } = await running()
    await a.write("x.md", "x\n")
    await commitAll(a.repo.root, "write x")
    server.beforeNextAppend = async () => {
      throw new SyncNetworkError(new TypeError("fetch failed"))
    }
    const failed = a.engine.nextCycle()
    a.engine.notifyLocalCommit()
    a.clock.advance(LOCAL_DEBOUNCE_MS)
    await failed.catch(() => undefined)
    expect(server.head).toBe(0)

    await a.engine.stop({ flushLocal: true })

    expect(server.head).toBe(1)
  },
  GIT_TEST_TIMEOUT,
)

test(
  "#given nothing written since the last cycle #when the engine stops with flushLocal #then no extra cycle runs",
  async () => {
    const { a } = await running()
    const before = a.engine.cyclesRun
    await a.engine.stop({ flushLocal: true })
    expect(a.engine.cyclesRun).toBe(before)
  },
  GIT_TEST_TIMEOUT,
)

test(
  "#given a pending commit #when the engine stops without flushLocal #then nothing is pushed and the commit waits for the next start",
  async () => {
    const { server, a } = await running()
    await a.write("x.md", "x\n")
    await commitAll(a.repo.root, "write x")
    a.engine.notifyLocalCommit()
    await a.engine.stop()
    expect(server.head).toBe(0)
  },
  GIT_TEST_TIMEOUT,
)

test(
  "#given the service is unreachable #when the final cycle fails #then the stop says at warn that the changes upload on the next start",
  async () => {
    const lines: { line: string; level: string | undefined }[] = []
    const { server, a } = await running((line, level) => lines.push({ line, level }))
    await a.write("x.md", "x\n")
    await commitAll(a.repo.root, "write x")
    server.beforeNextAppend = async () => {
      throw new SyncNetworkError(new TypeError("fetch failed"))
    }
    await a.engine.stop({ flushLocal: true })
    expect(server.head).toBe(0)
    expect(lines).toContainEqual({
      line: "sync: local changes were not uploaded before sync stopped; they upload the next time sync starts on this device",
      level: "warn",
    })
  },
  GIT_TEST_TIMEOUT,
)
