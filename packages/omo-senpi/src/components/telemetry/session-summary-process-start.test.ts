import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"

import { prepareProcessStartTime, readProcessStartTime } from "./session-summary-process-start"

// #16191: the owner registry and liveness check read start times on the engine's main thread. A `ps` child there
// froze the whole event loop when its posix_spawn stalled, so no platform may start a process for this read.
const spies = [
  spyOn(childProcess, "execFileSync"),
  spyOn(childProcess, "spawnSync"),
  spyOn(childProcess, "execSync"),
  spyOn(childProcess, "execFile"),
  spyOn(childProcess, "spawn"),
]
afterEach(() => {
  for (const spy of spies) spy.mockClear()
})
const spawned = () => spies.reduce((total, spy) => total + spy.mock.calls.length, 0)

describe("process start time probe", () => {
  test.each(["darwin", "linux", "freebsd", "win32"] as const)(
    "#given platform %s #when the start time of a live pid is read #then no child process is started",
    async (platform) => {
      await prepareProcessStartTime(platform)
      readProcessStartTime(process.pid, platform)
      readProcessStartTime(2_147_483_000, platform)
      expect(spawned()).toBe(0)
    },
  )

  test.if(process.platform === "darwin")(
    "#given libproc bound on macOS #when this process's start time is read twice #then it is the same epoch token",
    async () => {
      await prepareProcessStartTime()
      const first = readProcessStartTime(process.pid)
      expect(first).toMatch(/^epoch:\d+$/)
      expect(readProcessStartTime(process.pid)).toBe(first)
      expect(readProcessStartTime(2_147_483_000)).toBeNull()
    },
  )

  test.if(process.platform === "linux")(
    "#given /proc on Linux #when this process's start time is read #then it is the proc tick token",
    () => {
      expect(readProcessStartTime(process.pid)).toMatch(/^proc:\d+$/)
      expect(readProcessStartTime(2_147_483_000)).toBeNull()
    },
  )
})
