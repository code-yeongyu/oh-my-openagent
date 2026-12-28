import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { once } from "node:events"
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { rename, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"

import { readTuiTurn, tuiTurnPublisher } from "./tui-turn"
import { testBudgetSignal } from "../../../../../test-support/test-deadline"
import { shortTempDir } from "../../../test-support/short-tmp"

const TICK_MS = 3_000

const cleanups: Array<() => void | Promise<void>> = []
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(async () => {
  jest.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function controlSocket(): Promise<string> {
  const directory = shortTempDir("thr-beat-")
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const socket = join(directory, "t-0123456789abcdef.sock")
  const server = createServer()
  const listening = once(server, "listening")
  server.listen(socket)
  await listening
  cleanups.push(() => void server.close())
  writeFileSync(socket + ".secret", Buffer.alloc(32, 7))
  return socket
}

/** The real files, with each call to one operation held until the test lets it run. */
function slowDisk(held: "writeFile" | "rename") {
  const calls: Array<{ readonly release: () => void }> = []
  const waiting: Array<() => void> = []
  const removed: Array<() => void> = []
  async function hold() {
    const gate = Promise.withResolvers<void>()
    calls.push({ release: gate.resolve })
    waiting.shift()?.()
    await gate.promise
  }
  return {
    calls,
    nextCall: () => new Promise<void>((resolve) => waiting.push(resolve)),
    /** An abandoned refresh removes its unfinished file last. */
    nextRemoval: () => new Promise<void>((resolve) => removed.push(resolve)),
    files: {
      async writeFile(path: string, data: string, options: { mode: number; flag: string }) {
        if (held !== "writeFile") return writeFile(path, data, options)
        await writeFile(path, data.slice(0, data.length / 2), options)
        await hold()
        await writeFile(path, data)
      },
      async rename(from: string, to: string) {
        if (held === "rename") await hold()
        await rename(from, to)
      },
      async rm(path: string, options: { force: boolean }) {
        await rm(path, options)
        removed.shift()?.()
      },
    },
  }
}

const session = { durableId: "beat", sessionPath: () => null, cwd: "/work" }
const recordTime = (socket: string): number => JSON.parse(readFileSync(socket + ".turn", "utf8").slice(65)).at
const turnFiles = (socket: string) => readdirSync(join(socket, "..")).filter((name) => name.includes(".turn"))

describe.skipIf(process.platform === "win32")("TUI turn heartbeat on a slow disk", () => {
  test("a refresh returns to the event loop before its write ends, and readers keep the last complete record", async () => {
    const socket = await controlSocket()
    const disk = slowDisk("writeFile")
    const publisher = tuiTurnPublisher(socket, session, () => {}, disk.files)
    cleanups.push(() => publisher.stop())
    publisher.start()
    const first = recordTime(socket)

    const writing = disk.nextCall()
    jest.advanceTimersByTime(TICK_MS)

    expect(recordTime(socket)).toBe(first)
    await writing
    expect(recordTime(socket)).toBe(first)
    expect((await readTuiTurn(socket))?.sessionId).toBe("beat")
  })

  test("ticks during a slow refresh leave one refresh waiting, and it carries the time it starts", async () => {
    const socket = await controlSocket()
    const disk = slowDisk("rename")
    const publisher = tuiTurnPublisher(socket, session, () => {}, disk.files)
    cleanups.push(() => publisher.stop())
    publisher.start()
    const first = recordTime(socket)

    let renaming = disk.nextCall()
    jest.advanceTimersByTime(TICK_MS)
    await renaming
    jest.advanceTimersByTime(TICK_MS * 3)
    expect(disk.calls).toHaveLength(1)

    renaming = disk.nextCall()
    disk.calls[0]?.release()
    await renaming
    expect(recordTime(socket)).toBe(first + TICK_MS)
    expect(disk.calls).toHaveLength(2)

    // The next tick starts a third refresh only after the second one ended: nothing else was queued.
    renaming = disk.nextCall()
    jest.advanceTimersByTime(TICK_MS)
    disk.calls[1]?.release()
    await renaming
    expect(recordTime(socket)).toBe(first + TICK_MS * 4)
    expect(disk.calls).toHaveLength(3)
  })

  test.each(["writeFile", "rename"] as const)(
    "a %s that ends after the turn does not bring the record back",
    async (operation) => {
      const socket = await controlSocket()
      const disk = slowDisk(operation)
      const lines: string[] = []
      const publisher = tuiTurnPublisher(socket, session, (line) => lines.push(line), disk.files)
      publisher.start()
      const held = disk.nextCall()
      jest.advanceTimersByTime(TICK_MS)
      await held
      jest.advanceTimersByTime(TICK_MS)

      publisher.stop()
      expect(await readTuiTurn(socket)).toBeUndefined()
      const abandoned = disk.nextRemoval()
      disk.calls[0]?.release()
      await abandoned

      expect(turnFiles(socket)).toEqual([])
      expect(disk.calls).toHaveLength(1)
      expect(lines).toEqual([])
    },
  )

  const nextTurn = (publisher: ReturnType<typeof tuiTurnPublisher>) => {
    publisher.stop()
    publisher.start()
  }
  const publishAgainInTurn = (publisher: ReturnType<typeof tuiTurnPublisher>) => publisher.publish()
  test.each([
    ["the next turn", "writeFile", nextTurn],
    ["the next turn", "rename", nextTurn],
    ["another publish", "writeFile", publishAgainInTurn],
    ["another publish", "rename", publishAgainInTurn],
  ] as const)(
    "%s lands at once during a slow %s, and the older refresh does not replace it",
    async (_, operation, publishAgain) => {
      const socket = await controlSocket()
      const disk = slowDisk(operation)
      const publisher = tuiTurnPublisher(socket, session, () => {}, disk.files)
      cleanups.push(() => publisher.stop())
      publisher.start()
      const first = recordTime(socket)
      const held = disk.nextCall()
      jest.advanceTimersByTime(TICK_MS)
      await held
      jest.advanceTimersByTime(1)

      publishAgain(publisher)
      expect(recordTime(socket)).toBe(first + TICK_MS + 1)
      const abandoned = disk.nextRemoval()
      disk.calls[0]?.release()
      await abandoned

      expect(recordTime(socket)).toBe(first + TICK_MS + 1)
      expect((await readTuiTurn(socket))?.sessionId).toBe("beat")
    },
  )

  test("a process killed during a refresh is not a running turn", async () => {
    jest.useRealTimers()
    const socket = await controlSocket()
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { rename, rm } from "node:fs/promises"
      import { writeFileSync } from "node:fs"
      import { tuiTurnPublisher } from "./tui-turn"
      let tick
      globalThis.setInterval = (callback) => ((tick = callback), { unref() {} })
      const held = () => {
        writeFileSync(1, "refreshing")
        return new Promise(() => {})
      }
      const session = { durableId: "killed", sessionPath: () => null }
      tuiTurnPublisher(${JSON.stringify(socket)}, session, () => {}, { writeFile: held, rename, rm }).start()
      tick()
      process.stdin.resume()
    `,
      ],
      { cwd: import.meta.dir, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    )
    cleanups.push(async () => {
      child.kill("SIGKILL")
      await child.exited
    })
    const signal = testBudgetSignal("the child to hold a refresh")
    signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true })
    const ready = await child.stdout.getReader().read()
    expect(new TextDecoder().decode(ready.value)).toBe("refreshing")
    expect((await readTuiTurn(socket))?.sessionId).toBe("killed")

    child.kill("SIGKILL")
    await child.exited

    expect(await readTuiTurn(socket)).toBeUndefined()
  })
})
