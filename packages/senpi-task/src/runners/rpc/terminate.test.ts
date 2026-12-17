import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "bun:test"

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
  test("#given a pending fallback lookup #when the root exits #then its handle closes only after lookup exit", async () => {
    const events: string[] = []
    const root = spawn(process.execPath, [PROCESS_TREE_PATH, "lookup-barrier"], {
      stdio: ["pipe", "pipe", "ignore", "ipc"],
      windowsHide: true,
    })
    const lookup = spawn(process.execPath, [PROCESS_TREE_PATH, "lookup"], { stdio: "pipe", windowsHide: true })
    const lookupExit = once(lookup, "exit")
    try {
      if (!root.stdout) throw new Error("missing root readiness pipe")
      await once(root.stdout, "data")
      await terminateWindowsProcessTree(
        root,
        { park: true },
        undefined,
        () => {
          events.push("spawn")
          root.send("lookup started")
          return lookup
        },
        () => ({
          survivors: () => {
            events.push("survivors")
            return []
          },
          close: () => {
            events.push("close")
          },
        }),
      )
      expect(root.exitCode).toBe(0)
      expect(lookup.exitCode).toBeNull()
      expect(events).toEqual(["spawn", "survivors"])
      lookup.stdin.end()
      await lookupExit
      expect(events).toEqual(["spawn", "survivors", "close"])
    } finally {
      for (const child of [root, lookup]) {
        if (child.exitCode === null && child.signalCode === null) await terminateRpcChild(child)
      }
    }
  })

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
