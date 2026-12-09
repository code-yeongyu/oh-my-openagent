import { expect } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"

import { prepareProcessStartTime, readProcessStartTime } from "./session-summary-process-start"

export const hasProcessStartTime = process.platform === "darwin" || process.platform === "linux"

/** Models a stale registry slot now occupied by a live same-user process, without forcing actual PID reuse. */
export async function withLivePid(
  run: (pid: number, writerStartTime: string | null, stop: () => Promise<void>) => Promise<void>,
): Promise<void> {
  await prepareProcessStartTime()
  const writerStartTime = readProcessStartTime(process.pid)

  // Darwin's token is rounded to seconds (Linux uses ticks). Start the other process at least a full
  // second after the writer started, then verify the real tokens differ before testing liveness.
  if (hasProcessStartTime) {
    expect(writerStartTime).toBeString()
    const waitMs = Math.ceil(1_100 - process.uptime() * 1_000)
    if (waitMs > 0) await Bun.sleep(waitMs)
  } else {
    expect(writerStartTime).toBeNull()
  }
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
    env: process.env,
    stdio: ["ignore", "ignore", "inherit"],
  })
  await once(child, "spawn")
  const pid = child.pid
  if (pid === undefined) throw new Error("spawned PID fixture has no process id")
  const exited = once(child, "exit")
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    child.kill()
    await exited
  }
  try {
    process.kill(pid, 0)
    const otherStartTime = readProcessStartTime(pid)
    if (hasProcessStartTime) {
      expect(otherStartTime).toBeString()
      expect(otherStartTime).not.toBe(writerStartTime)
    } else {
      expect(otherStartTime).toBeNull()
    }
    await run(pid, writerStartTime, stop)
    if (!stopped) {
      process.kill(pid, 0)
      expect(readProcessStartTime(pid)).toBe(otherStartTime)
    }
  } finally {
    await stop()
  }
}
