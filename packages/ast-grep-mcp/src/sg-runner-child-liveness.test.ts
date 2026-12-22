import { afterEach, describe, expect, it } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, watch, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTree } from "../../../test-support/remove-tree"
import { spawnSgRunner } from "./sg-runner"
import {
  fixtureWritePidSnippet,
  isRecordedChildAlive,
  openWindowsProcessQueryHandle,
  parseRecordedChild,
  readRecordedChild,
  readWindowsProcessCreationTime,
} from "./sg-runner-child-liveness.test-support"

const directories: string[] = []
const liveChildren: ReturnType<typeof spawn>[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-sg-liveness-"))
  directories.push(dir)
  return dir
}

function waitForFile(directory: string, filename: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const target = join(directory, filename)
    let settled = false
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      watcher.close()
      if (error !== undefined) reject(error)
      else resolve()
    }
    const watcher = watch(directory, () => {
      if (existsSync(target)) finish()
    })
    watcher.once("error", (error) => finish(error))
    if (existsSync(target)) finish()
  })
}

async function spawnFixtureChild(directory: string, marker: string) {
  const scriptPath = join(directory, "child.js")
  writeFileSync(
    scriptPath,
    `const fs = require("node:fs");
const marker = process.argv[2];
${fixtureWritePidSnippet()}
writePidAtomically(marker);
fs.writeFileSync(marker + ".ready", "ready\\n");
setInterval(() => {}, 1000);
`,
  )
  const ready = waitForFile(directory, "child.ready")
  const child = spawn(process.execPath, [scriptPath, marker], {
    cwd: directory,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  liveChildren.push(child)
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve())
  })
  await ready
  return { child, closed }
}

afterEach(async () => {
  const pending = liveChildren.splice(0)
  for (const child of pending) {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
  await Promise.all(
    pending.map((child) =>
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            child.once("close", () => resolve())
          }),
    ),
  )
  await Promise.all(directories.splice(0).map((dir) => removeTree(dir)))
})

describe("sg-runner child liveness helper", () => {
  it("#given a real child killed while leaving an empty 0-byte pid marker #when checked #then it reports not_started without probing pid 0", async () => {
    const dir = makeTempDir()
    const marker = join(dir, "empty-pid-child")
    const scriptPath = join(dir, "empty-pid-fixture.js")
    writeFileSync(
      scriptPath,
      `const fs = require("node:fs");
const marker = process.argv[2];
fs.writeFileSync(marker + ".pid", "");
fs.writeFileSync(marker + ".ready", "ready\\n");
setInterval(() => {}, 1000);
`,
    )
    const ready = waitForFile(dir, "empty-pid-child.ready")
    const controller = new AbortController()
    const running = spawnSgRunner({
      sgPath: process.execPath,
      args: [scriptPath, marker],
      workdir: dir,
      signal: controller.signal,
    })
    const outcome = running.then(
      (value) => ({ status: "resolved" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    )
    await ready
    controller.abort()

    expect(await outcome).toMatchObject({ status: "rejected", error: { code: "ABORTED" } })

    const lookup = readRecordedChild(marker)
    expect(lookup).toEqual({ kind: "not_started", reason: "empty" })
    expect(() => isRecordedChildAlive({ pid: 0, creationTime: null })).toThrow(RangeError)
    await removeTree(dir)
    expect(existsSync(dir)).toBe(false)
  })

  it("#given absent, zero, negative, or truncated pid markers #when parsed #then all classify as not_started", () => {
    const dir = makeTempDir()

    expect(readRecordedChild(join(dir, "missing"))).toEqual({ kind: "not_started", reason: "absent" })
    expect(parseRecordedChild("0")).toEqual({ kind: "not_started", reason: "non_numeric" })
    expect(parseRecordedChild("-1")).toEqual({ kind: "not_started", reason: "non_numeric" })
    expect(parseRecordedChild('{"pid":0,"creationTime":null}')).toEqual({
      kind: "not_started",
      reason: "non_numeric",
    })
    expect(parseRecordedChild('{"pid":123')).toEqual({ kind: "not_started", reason: "non_numeric" })
    expect(parseRecordedChild('{"pid":123,"creationTime":"0"}')).toEqual({
      kind: "not_started",
      reason: "non_numeric",
    })
  })

  it("#given a non-ENOENT read error on the pid marker #when read #then the error is rethrown instead of masked as not_started", () => {
    const dir = makeTempDir()
    const marker = join(dir, "unreadable-dir")
    mkdirSync(`${marker}.pid`)

    expect(() => readRecordedChild(marker)).toThrow()
  })

  it("#given a real child publishing its identity atomically #when probed alive then killed #then liveness transitions from true to false", async () => {
    const dir = makeTempDir()
    const marker = join(dir, "child")
    const { child, closed } = await spawnFixtureChild(dir, marker)

    const lookup = readRecordedChild(marker)
    expect(lookup.kind).toBe("recorded")
    if (lookup.kind !== "recorded") return

    expect(child.pid).toBeDefined()
    expect(lookup.child.pid).toBe(child.pid ?? -1)
    if (process.platform === "win32") {
      expect(lookup.child.creationTime).not.toBeNull()
      expect((lookup.child.creationTime ?? 0n) > 0n).toBe(true)
    }
    expect(isRecordedChildAlive(lookup.child)).toBe(true)

    child.kill()
    await closed

    expect(isRecordedChildAlive(lookup.child)).toBe(false)
  })

  it.skipIf(process.platform !== "win32")(
    "#given a dead Windows child with an OpenProcess handle still held open #when probed #then liveness reports false",
    async () => {
      const dir = makeTempDir()
      const marker = join(dir, "child")
      const { child, closed } = await spawnFixtureChild(dir, marker)
      const lookup = readRecordedChild(marker)
      expect(lookup.kind).toBe("recorded")
      if (lookup.kind !== "recorded") return

      const held = openWindowsProcessQueryHandle(lookup.child.pid)
      expect(held).not.toBeNull()
      try {
        child.kill()
        await closed

        expect(isRecordedChildAlive(lookup.child)).toBe(false)
      } finally {
        held?.close()
      }
    },
  )

  it.skipIf(process.platform !== "win32")(
    "#given a live Windows process reusing a pid with a different creation time #when probed #then stale identity reports false",
    () => {
      const creationTime = readWindowsProcessCreationTime(process.pid)
      expect(creationTime).not.toBeNull()
      if (creationTime === null) return

      expect(isRecordedChildAlive({ pid: process.pid, creationTime })).toBe(true)
      expect(isRecordedChildAlive({ pid: process.pid, creationTime: creationTime - 1n })).toBe(false)
    },
  )
})
