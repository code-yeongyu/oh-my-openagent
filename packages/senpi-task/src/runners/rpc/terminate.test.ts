import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, spyOn, test } from "bun:test"

import { spawnFakeChild } from "./__fixtures__/spawn-fake"
import { terminateRpcChild, terminateWindowsProcessTree } from "./terminate"

const isWin32 = process.platform === "win32"
const PROCESS_TREE_PATH = fileURLToPath(new URL("./__fixtures__/process-tree.mjs", import.meta.url))

function onExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }))
  })
}

describe("terminateRpcChild", () => {
  test("#given an unavailable parent snapshot #when parking #then EOF releases the writer without taskkill", async () => {
    const root = mkdtempSync(join(tmpdir(), "rpc-park-no-snapshot-"))
    const marker = join(root, "synthetic-owner")
    const owner = fileURLToPath(new URL("./__fixtures__/park-owner.mjs", import.meta.url))
    const child = spawn(process.execPath, [owner, marker], { stdio: "pipe", windowsHide: true })
    const closed = once(child, "close")
    let reads = 0
    let forced = 0
    try {
      await once(child.stdout, "data")
      expect(existsSync(marker)).toBe(true)
      await terminateWindowsProcessTree(
        child,
        { park: true },
        () => {
          reads++
          return null
        },
        () => {
          forced++
          throw new Error("taskkill attempted instead of EOF")
        },
      )
      expect(reads).toBe(1)
      expect(forced).toBe(0)
      expect(child.exitCode).toBe(0)
      expect(existsSync(marker)).toBe(false)
    } finally {
      if (child.exitCode === null && child.signalCode === null) await terminateRpcChild(child)
      await closed
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given an EOF-cooperating root #when parking #then its uncooperative descendant is gone", () =>
    checkParkedTree("park"))

  test("#given a root exiting after grace #when it beats taskkill lookup #then only its own descendant is reaped", () =>
    checkParkedTree("late-park"))

  async function checkParkedTree(mode: "park" | "late-park") {
    const sibling = spawn(process.execPath, [PROCESS_TREE_PATH, "descendant"], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
    const ready = once(sibling.stdout, "data")
    const child = spawn(process.execPath, [PROCESS_TREE_PATH, mode], {
      stdio: mode === "park" ? ["pipe", "pipe", "ignore"] : ["pipe", "pipe", "ignore", "ipc"],
      windowsHide: true,
    })
    let pid: number | undefined
    try {
      if (!child.stdout) throw new Error("missing tree readiness pipe")
      const [[chunk]] = await Promise.all([once(child.stdout, "data"), ready])
      pid = Number.parseInt(String(chunk).trim(), 10)
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
      if (!sibling.pid) throw new Error("missing sibling pid")
      expect(isRunning(pid)).toBe(true)
      expect(isRunning(sibling.pid)).toBe(true)
      if (mode === "late-park") {
        let fallback = 0
        await terminateWindowsProcessTree(child, { park: true }, undefined, () => {
          fallback++
          child.send("lookup started")
          // The live sibling stands in for the still-pending lookup. It
          // cannot close first or perform the descendant cleanup for us.
          return sibling
        })
        expect(fallback).toBe(1)
      } else {
        const stop = isWin32 ? terminateRpcChild : terminateWindowsProcessTree
        await stop(child, { park: true })
      }
      expect(child.exitCode).toBe(0)
      await waitUntilStopped(pid)
      expect(isRunning(pid)).toBe(false)
      expect(isRunning(sibling.pid)).toBe(true)
    } finally {
      try {
        if (child.exitCode === null && child.signalCode === null) await terminateRpcChild(child)
        if (pid !== undefined && Number.isSafeInteger(pid) && pid > 0 && isRunning(pid)) process.kill(pid, "SIGKILL")
      } finally {
        await terminateRpcChild(sibling, { sigkillDelayMs: 150 })
        if (sibling.pid) expect(isRunning(sibling.pid)).toBe(false)
      }
    }
  }

  test("#given a root exiting while the taskkill lookup is pending #when parking #then the tree handle closes once, after the lookup exits", async () => {
    // The handle pins the root PID while taskkill may still resolve it (#17033): an early close lets a reused PID be killed.
    const lookup = spawn(process.execPath, [PROCESS_TREE_PATH, "descendant"], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
    const child = spawn(process.execPath, [PROCESS_TREE_PATH, "late-park"], {
      stdio: ["pipe", "pipe", "ignore", "ipc"],
      windowsHide: true,
    })
    const events: string[] = []
    let descendant: number | undefined
    try {
      if (!child.stdout || !lookup.stdout) throw new Error("missing readiness pipe")
      const [[chunk]] = await Promise.all([once(child.stdout, "data"), once(lookup.stdout, "data")])
      descendant = Number.parseInt(String(chunk).trim(), 10)
      await terminateWindowsProcessTree(
        child,
        { park: true },
        undefined,
        () => {
          events.push("spawn")
          child.send("lookup started")
          return lookup
        },
        () => ({
          close: () => events.push("close"),
          survivors: () => {
            events.push("survivors")
            return []
          },
        }),
      )
      expect(child.exitCode).toBe(0)
      expect(events).toEqual(["spawn", "survivors"])

      const lookupExited = once(lookup, "exit")
      lookup.kill("SIGKILL")
      await lookupExited
      expect(events).toEqual(["spawn", "survivors", "close"])
    } finally {
      if (child.exitCode === null && child.signalCode === null) await terminateRpcChild(child)
      if (lookup.exitCode === null && lookup.signalCode === null) lookup.kill("SIGKILL")
      if (descendant !== undefined && Number.isSafeInteger(descendant) && descendant > 0 && isRunning(descendant))
        process.kill(descendant, "SIGKILL")
    }
  })

  test.skipIf(isWin32)(
    "#given a cooperating child #when terminating #then SIGTERM ends it without escalation",
    async () => {
      // given
      const child = spawnFakeChild()
      const exited = onExit(child)

      // when
      await terminateRpcChild(child, { sigkillDelayMs: 5_000 })

      // then
      const { signal } = await exited
      expect(signal).toBe("SIGTERM")
    },
  )

  test.skipIf(isWin32)(
    "#given a TERM-ignoring child #when terminating #then it escalates to SIGKILL within the budget",
    async () => {
      // given
      const child = spawnFakeChild({ ...process.env, FAKE_IGNORE_TERM: "1" })
      await new Promise<void>((resolve) => child.stdout?.once("data", () => resolve()))
      const exited = onExit(child)

      // when
      await terminateRpcChild(child, { sigkillDelayMs: 150 })

      // then
      const { signal } = await exited
      expect(signal).toBe("SIGKILL")
    },
  )

  test.skipIf(isWin32)(
    "#given a non-group-leader child #when terminating #then direct escalation remains available",
    async () => {
      // given
      const child = spawn(process.execPath, [PROCESS_TREE_PATH, "descendant"], {
        detached: false,
        stdio: ["ignore", "pipe", "ignore"],
      })
      if (!child.stdout) throw new Error("the child readiness pipe is missing")
      await once(child.stdout, "data")
      const pid = child.pid
      if (pid === undefined) throw new Error("non-group-leader child did not receive a pid")

      try {
        // when
        await terminateRpcChild(child, { sigkillDelayMs: 150 })

        // then
        expect(isRunning(pid)).toBe(false)
      } finally {
        if (isRunning(pid)) {
          child.kill("SIGKILL")
        }
      }
    },
  )

  test.skipIf(isWin32)(
    "#given a root the kernel cannot end #when terminating #then it gives up after one observation window",
    async () => {
      // given: a group that stays alive, and a root that never reports its exit. Signals are recorded, not sent.
      const child = Object.assign(new EventEmitter(), {
        pid: process.pid,
        exitCode: null,
        signalCode: null,
      }) as unknown as ChildProcess
      const kill = spyOn(process, "kill").mockImplementation(() => true)
      let bound: ReturnType<typeof setTimeout> | undefined
      try {
        // when
        const outcome = await Promise.race([
          terminateRpcChild(child, { sigkillDelayMs: 1 }).then(() => "gave up"),
          new Promise<string>((resolve) => {
            bound = setTimeout(() => resolve("still waiting"), 4_000)
          }),
        ])

        // then
        expect(outcome).toBe("gave up")
        expect(kill.mock.calls).toContainEqual([-process.pid, "SIGKILL"])
      } finally {
        clearTimeout(bound)
        kill.mockRestore()
      }
    },
  )

  test("#given an already-exited child #when terminating #then it resolves without throwing", async () => {
    // given
    const child = spawnFakeChild()
    await terminateRpcChild(child, { sigkillDelayMs: 200 })

    // when / then
    await terminateRpcChild(child, { sigkillDelayMs: 200 })
  })

  test.each([false, true])(
    "#given a child with a TERM-ignoring descendant #when terminating (park=%s) #then the whole process tree exits",
    async (park) => {
      // given
      const child = spawn(process.execPath, [PROCESS_TREE_PATH], {
        detached: !isWin32,
        stdio: [park ? "pipe" : "ignore", "pipe", "ignore"],
      })
      if (!child.stdout) throw new Error("the tree readiness pipe is missing")
      const [chunk] = await once(child.stdout, "data")
      const descendantPid = Number.parseInt(String(chunk).trim(), 10)
      expect(Number.isSafeInteger(descendantPid)).toBe(true)
      const exited = onExit(child)

      try {
        // when
        await terminateRpcChild(child, { sigkillDelayMs: 150, park })

        // then
        const { signal } = await exited
        if (!isWin32) expect(signal).toBe("SIGKILL")
        await waitUntilStopped(descendantPid)
        expect(isRunning(descendantPid)).toBe(false)
      } finally {
        if (isRunning(descendantPid)) {
          process.kill(descendantPid, "SIGKILL")
        }
      }
    },
  )
})

async function waitUntilStopped(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000
  while (isRunning(pid) && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

function isRunning(pid: number): boolean {
  if (!isWin32) {
    const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
    })
    return result.status === 0 && !result.stdout.trim().startsWith("Z")
  }
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
