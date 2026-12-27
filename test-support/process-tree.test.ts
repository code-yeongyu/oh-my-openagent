import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdtempSync, readFileSync, readlinkSync, realpathSync, watch } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runProcessTree } from "./process-tree"
import { removeTreeSync } from "./remove-tree"
import { testBudgetSignal } from "./test-deadline"

const GRANDCHILD_START_TIMEOUT_MS = 10_000

test("#given an isolated CLI that exits 137 #when it finishes before the deadline #then the run is not a timeout", async () => {
  // given
  const env = { PATH: process.env.PATH ?? "", TEST_CLI_EXIT: "137" }
  const command = "process.exitCode = Number(process.env.TEST_CLI_EXIT ?? 0)"

  // when
  const result = await runProcessTree(process.execPath, ["-e", command], {
    cwd: process.cwd(),
    env,
    deadline: testBudgetSignal("the isolated CLI to exit"),
  })

  // then
  expect(result).toMatchObject({ status: 137, signal: null, timedOut: false, released: true })
})

// /proc shows which directory a process holds as its cwd: the handle Windows refuses to delete under (#16444).
describe.skipIf(process.platform !== "linux")("runProcessTree", () => {
  test("#given a grandchild holding the fixture as its cwd #when the deadline fires #then the whole tree is released before the run settles", async () => {
    // given
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), "omo-process-tree-")))
    let grandchild = 0
    onTestFinished(() => {
      if (grandchild > 0) {
        try {
          process.kill(grandchild, "SIGKILL")
        } catch {
          // Already gone, as the fix intends.
        }
      }
      removeTreeSync(fixture)
    })
    const watcher = watch(fixture)
    const grandchildStarted = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`grandchild never wrote its pid in ${GRANDCHILD_START_TIMEOUT_MS} ms`)),
        GRANDCHILD_START_TIMEOUT_MS,
      )
      watcher.on("change", (_event, name) => {
        if (name !== "grandchild.pid") return
        clearTimeout(timer)
        resolve()
      })
    }).finally(() => watcher.close())
    const deadline = new AbortController()
    const run = runProcessTree(
      "sh",
      ["-c", "sleep 300 & echo $! > grandchild.pid.tmp && mv grandchild.pid.tmp grandchild.pid; wait"],
      { cwd: fixture, deadline: deadline.signal },
    )
    await grandchildStarted
    grandchild = Number(readFileSync(join(fixture, "grandchild.pid"), "utf8").trim())
    expect(readlinkSync(`/proc/${grandchild}/cwd`)).toBe(fixture)

    // when
    deadline.abort()
    const result = await run

    // then
    expect({ timedOut: result.timedOut, released: result.released }).toEqual({ timedOut: true, released: true })
  })
})
