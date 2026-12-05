import { expect } from "bun:test"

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
  const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"], {
    env: process.env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  })
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    child.kill()
    await child.exited
  }
  try {
    process.kill(child.pid, 0)
    const otherStartTime = readProcessStartTime(child.pid)
    if (hasProcessStartTime) {
      expect(otherStartTime).toBeString()
      expect(otherStartTime).not.toBe(writerStartTime)
    } else {
      expect(otherStartTime).toBeNull()
    }
    await run(child.pid, writerStartTime, stop)
    if (!stopped) {
      process.kill(child.pid, 0)
      expect(readProcessStartTime(child.pid)).toBe(otherStartTime)
    }
  } finally {
    await stop()
  }
}
