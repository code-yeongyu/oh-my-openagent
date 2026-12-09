import { afterEach, expect, spyOn, test, mock } from "bun:test"
import * as childProcess from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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

test("a failed Windows process listing authorizes neither graceful nor forced tree termination", () => {
  spyOn(childProcess, "spawnSync").mockImplementation(() => {
    return { status: 1, stdout: "", stderr: "listing unavailable", pid: 0, output: [], signal: null }
  })
  expect([windowsTaskkillArgs(ROOT, false), windowsTaskkillArgs(ROOT, true)]).toEqual([[], []])
})

test("#given a failed Windows process listing #when the family sweep ends a live target #then it reports a failure, never a kill, and runs no taskkill", async () => {
  // given: a live target whose tree cannot be listed
  const target = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000_000)"], { stdio: "ignore" })
  const stampDir = mkdtempSync(join(tmpdir(), "omo-win-sweep-"))
  const taskkillCalls: string[][] = []
  try {
    const pid = target.pid
    if (pid === undefined) throw new Error("the target process did not start")
    spyOn(childProcess, "spawnSync").mockImplementation(() => {
      return { status: 1, stdout: "", stderr: "listing unavailable", pid: 0, output: [], signal: null }
    })
    spyOn(childProcess, "execFile").mockImplementation(((command: string, args: string[]) => {
      if (command !== "taskkill.exe") throw new Error(`unexpected execFile ${command}`)
      taskkillCalls.push(args)
    }) as unknown as typeof childProcess.execFile)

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
  spyOn(childProcess, "spawnSync").mockImplementation(((command: string) => {
    if (command !== "powershell.exe") throw new Error(`unexpected spawnSync ${command}`)
    return { status: 0, stdout: PROCESS_ROWS, stderr: "", pid: 0, output: [], signal: null }
  }) as unknown as typeof childProcess.spawnSync)
  spyOn(childProcess, "execFile").mockImplementation(((
    command: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null) => void,
  ) => {
    if (command !== "taskkill.exe") throw new Error(`unexpected execFile ${command}`)
    taskkillCalls.push(args)
    callback(null)
  }) as unknown as typeof childProcess.execFile)

  // when
  await terminateProcessTree(ROOT, { childClosed: Promise.resolve(), graceMs: 0, platform: "win32", waitMs: 0 })

  // then
  expect(taskkillCalls).toEqual([["/PID", String(ROOT), "/PID", "5001"]])
})
