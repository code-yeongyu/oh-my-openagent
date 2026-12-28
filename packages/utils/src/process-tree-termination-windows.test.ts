import { afterEach, expect, spyOn, test, mock } from "bun:test"
import * as childProcess from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventEmitter } from "node:events"
import { executeHookCommand } from "./command-executor/execute-hook-command"
import { createDefaultProcessKiller } from "./process-sweep/exec"
import { runProcessFamilySweep } from "./process-sweep/family-sweeper"
import { terminateProcessTree } from "./process-tree-termination"
import { windowsTaskkillArgs } from "./windows-taskkill-args"

// #11006: Windows never rewrites ParentProcessId, so taskkill /T also ends an older unrelated process that names a
// recycled parent PID. The tree is read once and only descendants created after their parent are signalled.
const ROOT = 2_147_480_001 // not a live PID here, so the forced pass is skipped and nothing real is signalled
const PROCESS_ROWS = [
  `${ROOT} 4 200 node.exe`,
  `5001 ${ROOT} 300 bash.exe`,
  `5002 ${ROOT} 100 older-unrelated.exe`,
].join("\r\n")

afterEach(() => mock.restore())

const SLOW_LISTING_MS = 300

// Both listing forms take SLOW_LISTING_MS: the synchronous one holds the thread, the asynchronous one a timer.
function mockSlowListing(rows: () => string): void {
  spyOn(childProcess, "spawnSync").mockImplementation(((command: string) => {
    if (command !== "powershell.exe") throw new Error(`unexpected spawnSync ${command}`)
    const until = Date.now() + SLOW_LISTING_MS
    while (Date.now() < until) {}
    return { status: 0, stdout: rows(), stderr: "", pid: 0, output: [], signal: null }
  }) as unknown as typeof childProcess.spawnSync)
  spyOn(childProcess, "execFile").mockImplementation(((
    command: string,
    _args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string) => void,
  ) => {
    if (command !== "powershell.exe") throw new Error(`unexpected execFile ${command}`)
    setTimeout(() => callback(null, rows()), SLOW_LISTING_MS)
  }) as unknown as typeof childProcess.execFile)
}

test("#given a slow Windows process listing #when taskkill arguments are planned #then the event loop keeps running", async () => {
  // given
  mockSlowListing(() => PROCESS_ROWS)
  const order: string[] = []
  const timer = new Promise<void>((resolveTimer) =>
    setTimeout(() => {
      order.push("timer")
      resolveTimer()
    }, 0),
  )

  // when
  const planned = Promise.resolve(windowsTaskkillArgs(ROOT, true)).then((args) => {
    order.push("listing")
    return args
  })

  // then
  const [args] = await Promise.all([planned, timer])
  expect(args).toEqual(["/F", "/PID", String(ROOT), "/PID", "5001"])
  expect(order).toEqual(["timer", "listing"])
})

test("#given a slow Windows process listing #when a hook times out #then the timeout result does not wait for the tree kill", async () => {
  // given
  const realSpawn = childProcess.spawn
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")
  let hook: childProcess.ChildProcess | undefined
  const order: string[] = []
  let taskkillArgs: string[] = []
  let onTaskkill: () => void = () => {}
  const taskkillRan = new Promise<void>((resolveTaskkill) => (onTaskkill = resolveTaskkill))
  mockSlowListing(() => `${hook?.pid} 4 200 cmd.exe`)
  spyOn(childProcess, "spawn").mockImplementation(((command: string, ...rest: unknown[]) => {
    if (command !== "taskkill") {
      hook = Reflect.apply(realSpawn, childProcess, [command, ...rest])
      return hook
    }
    order.push("taskkill")
    taskkillArgs = Array.isArray(rest[0]) ? rest[0] : []
    const killer = new EventEmitter()
    queueMicrotask(() => killer.emit("close", 0))
    onTaskkill()
    return killer
  }) as unknown as typeof childProcess.spawn)
  Object.defineProperty(process, "platform", { value: "win32" })
  try {
    // when
    const result = await executeHookCommand(`"${process.execPath}" -e "setTimeout(() => {}, 1000)"`, "", tmpdir(), {
      timeoutMs: 20,
    })
    order.push("result")
    let breaker: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      taskkillRan,
      new Promise<never>((_, reject) => {
        breaker = setTimeout(() => reject(new Error("waited 5s for the tree kill, taskkill never ran")), 5_000)
      }),
    ]).finally(() => clearTimeout(breaker))

    // then
    expect(result.exitCode).toBe(124)
    expect(order).toEqual(["result", "taskkill"])
    expect(taskkillArgs).toEqual(["/F", "/PID", String(hook?.pid)])
  } finally {
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform)
    hook?.kill()
  }
})

const FAILED_LISTING = { error: new Error("listing unavailable") }

function mockExecFile(listing: { error: Error } | { stdout: string }, taskkillCalls: string[][]): void {
  spyOn(childProcess, "execFile").mockImplementation(((
    command: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string) => void,
  ) => {
    if (command === "powershell.exe") {
      if ("error" in listing) callback(listing.error, "")
      else callback(null, listing.stdout)
      return
    }
    if (command !== "taskkill.exe") throw new Error(`unexpected execFile ${command}`)
    taskkillCalls.push(args)
    callback(null, "")
  }) as unknown as typeof childProcess.execFile)
}

test("a failed Windows process listing authorizes neither graceful nor forced tree termination", async () => {
  mockExecFile(FAILED_LISTING, [])
  expect(await Promise.all([windowsTaskkillArgs(ROOT, false), windowsTaskkillArgs(ROOT, true)])).toEqual([[], []])
})

test("#given a failed Windows process listing #when the family sweep ends a live target #then it reports a failure, never a kill, and runs no taskkill", async () => {
  // given: a live target whose tree cannot be listed
  const target = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000_000)"], { stdio: "ignore" })
  const stampDir = mkdtempSync(join(tmpdir(), "omo-win-sweep-"))
  const taskkillCalls: string[][] = []
  try {
    const pid = target.pid
    if (pid === undefined) throw new Error("the target process did not start")
    mockExecFile(FAILED_LISTING, taskkillCalls)

    // when
    const result = await runProcessFamilySweep(
      {
        familyLabel: "windows test family",
        stampFile: join(stampDir, "stamp"),
        collect: async () => ({ candidates: [{ pid }], killList: [{ pid }], spared: [] }),
      },
      { force: true, graceMs: 0, killer: createDefaultProcessKiller("win32") },
    )

    // then
    expect(result.killed).toEqual([])
    expect(result.failed.map(({ pid: failedPid, stage }) => [failedPid, stage])).toEqual([[pid, "terminate"]])
    expect(taskkillCalls).toEqual([])
  } finally {
    target.kill()
    rmSync(stampDir, { recursive: true, force: true })
  }
})

test("#given a recycled parent PID #when a Windows tree is terminated #then only creation-checked PIDs are signalled", async () => {
  // given
  const taskkillCalls: string[][] = []
  mockExecFile({ stdout: PROCESS_ROWS }, taskkillCalls)

  // when
  await terminateProcessTree(ROOT, { childClosed: Promise.resolve(), graceMs: 0, platform: "win32", waitMs: 0 })

  // then
  expect(taskkillCalls).toEqual([["/PID", String(ROOT), "/PID", "5001"]])
})
