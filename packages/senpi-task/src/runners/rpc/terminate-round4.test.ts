import { afterEach, describe, expect, test } from "bun:test"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { once } from "node:events"

import { readProcessStartIdentity } from "../../platform/native-process"
import { rememberRpcChildRootStart, terminateRpcChild } from "./terminate"

const roots: ChildProcess[] = []
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      root.kill("SIGKILL")
    } catch {}
  }
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
function isZombie(pid: number): boolean {
  return spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
    .stdout.trim()
    .startsWith("Z")
}
async function waitUntil(what: string, predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`not seen within ${timeoutMs} ms: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
async function spawnRootWithGroupChild(capture: boolean) {
  const script = [
    'const { spawn } = require("node:child_process")',
    'const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" })',
    "process.stdout.write(String(child.pid) + String.fromCharCode(10), () => process.exit(0))",
  ].join(";")
  const root = spawn("node", ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] })
  roots.push(root)
  if (capture) rememberRpcChildRootStart(root)
  let output = ""
  const grandchild = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no grandchild pid")), 5000)
    root.stdout?.on("data", (chunk) => {
      output += String(chunk)
      const line = output.trim().split(/\s+/)[0]
      if (line !== undefined && /^\d+$/.test(line)) {
        clearTimeout(timer)
        resolve(Number(line))
      }
    })
  })
  if (root.exitCode === null) await new Promise<void>((resolve) => root.once("exit", () => resolve()))
  return { root, grandchild }
}

async function spawnLiveRootWithGroupChild() {
  const script = [
    'const { spawn } = require("node:child_process")',
    'const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" })',
    "process.stdout.write(String(child.pid) + String.fromCharCode(10)); setInterval(()=>{},1000)",
  ].join(";")
  const root = spawn("node", ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] })
  roots.push(root)
  let output = ""
  const grandchild = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no grandchild pid")), 5000)
    root.stdout?.on("data", (chunk) => {
      output += String(chunk)
      const line = output.trim().split(/\s+/)[0]
      if (line !== undefined && /^\d+$/.test(line)) {
        clearTimeout(timer)
        resolve(Number(line))
      }
    })
  })
  return { root, grandchild }
}

function rootStartOf(root: ChildProcess): string {
  if (root.pid === undefined) throw new Error("missing root pid")
  const start = readProcessStartIdentity(root.pid)
  if (start === null) throw new Error("missing root start identity")
  return start
}

describe("terminate child identity round 4", () => {
  test.skipIf(process.platform === "win32")(
    "a root-gone group captured while the root lived is still ended",
    async () => {
      const { root, grandchild } = await spawnRootWithGroupChild(true)
      expect(alive(grandchild)).toBe(true)
      await terminateRpcChild(root, { sigkillDelayMs: 100 })
      await waitUntil("the grandchild has ended", () => !alive(grandchild))
      expect(alive(grandchild)).toBe(false)
    },
  )

  test.skipIf(process.platform === "win32")("root gone with nothing captured keeps today's group kill", async () => {
    const { root, grandchild } = await spawnRootWithGroupChild(false)
    expect(alive(grandchild)).toBe(true)
    await terminateRpcChild(root, { sigkillDelayMs: 50 })
    await waitUntil("the grandchild has ended", () => !alive(grandchild))
    expect(alive(grandchild)).toBe(false)
  })

  test.skipIf(process.platform !== "darwin")(
    "on macOS a group with only an ended, uncollected member counts as ended",
    async () => {
      // The shell gives the job a group of its own and becomes a program that never collects it. A shell that is still
      // there when its job ends collects it itself, so the job ends only once that program has answered.
      const stay = 'process.stdout.write("kept\\n"); setInterval(() => {}, 1000)'
      const keeper = spawn("sh", ["-c", 'set -m; cat <&3 & echo $!; exec "$0" -e "$1"', process.execPath, stay], {
        stdio: ["ignore", "pipe", "ignore", "pipe"],
      })
      const root = spawn("true", { stdio: "ignore" })
      const rootExit = once(root, "exit")
      try {
        let output = ""
        for await (const chunk of keeper.stdout ?? []) if ((output += String(chunk)).includes("kept")) break
        const group = Number(output.split("\n")[0])
        expect(group).toBeGreaterThan(0)
        keeper.stdio[3]?.destroy()
        await rootExit
        await waitUntil("the group's member has ended and is not collected", () => isZombie(group))
        Object.defineProperty(root, "pid", { value: group })
        await terminateRpcChild(root, { sigkillDelayMs: 10 })
        expect(isZombie(group)).toBe(true)
      } finally {
        keeper.kill("SIGKILL")
      }
    },
  )

  test.skipIf(process.platform === "win32")(
    "a captured start that does not match a live foreign root sends no signal",
    async () => {
      const { root: captured, grandchild: ownGrandchild } = await spawnLiveRootWithGroupChild()
      const capturedGroup = captured.pid
      if (capturedGroup === undefined) throw new Error("missing captured root pid")
      rememberRpcChildRootStart(captured)
      const capturedStart = rootStartOf(captured)
      let foreign = await spawnLiveRootWithGroupChild()
      while (rootStartOf(foreign.root) === capturedStart) {
        const previous = foreign
        try {
          process.kill(-(previous.root.pid ?? 0), "SIGKILL")
        } catch {}
        foreign = await spawnLiveRootWithGroupChild()
      }
      const foreignPid = foreign.root.pid
      if (foreignPid === undefined) throw new Error("missing foreign root pid")
      try {
        expect(alive(ownGrandchild)).toBe(true)
        expect(alive(foreign.grandchild)).toBe(true)
        Object.defineProperty(captured, "pid", { value: foreignPid, writable: true, configurable: true })
        await terminateRpcChild(captured, { sigkillDelayMs: 100 })
        expect(alive(foreignPid)).toBe(true)
        expect(alive(foreign.grandchild)).toBe(true)
        expect(alive(ownGrandchild)).toBe(true)
      } finally {
        try {
          process.kill(-capturedGroup, "SIGKILL")
        } catch {}
        try {
          process.kill(-foreignPid, "SIGKILL")
        } catch {}
      }
    },
  )

  test.skipIf(process.platform === "win32")(
    "a group that exits on SIGTERM is noticed without waiting the whole delay",
    async () => {
      const { root, grandchild } = await spawnRootWithGroupChild(true)
      const started = Date.now()
      await terminateRpcChild(root, { sigkillDelayMs: 1000 })
      const elapsed = Date.now() - started
      await waitUntil("the grandchild has ended", () => !alive(grandchild))
      expect(alive(grandchild)).toBe(false)
      expect(elapsed).toBeLessThan(700)
    },
  )
})
