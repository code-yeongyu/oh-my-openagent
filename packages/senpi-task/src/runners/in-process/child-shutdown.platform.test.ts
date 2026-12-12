import { expect, test } from "bun:test"
import { join } from "node:path"

import { runFixtureScript } from "./__fixtures__/bounded-run"

const bridgeRun = join(import.meta.dir, "__fixtures__", "bridge-run.ts")

test("#16604: a failed Python probe fails bridge setup and shuts down the unadmitted session", async () => {
  // given a Python candidate that exits without reporting a version
  // when the real eval tool tries to open its first bridge
  const run = await runFixtureScript(bridgeRun, "probe-exit", 90_000)

  // then no turn starts, and the original eval error survives cleanup
  expect(run.exit, run.stderr).toBe(0)
  expect(JSON.parse(run.stdout)).toMatchObject({
    startError: expect.stringContaining("No py interpreter is available"),
  })
  expect(run.stderr).toContain("extension emit session_shutdown reason=quit")
  expect(run.stderr).not.toContain("waitForIdle start")
}, 120_000)

test("#16604: the session keeps its bridge until disposal after abrupt Python kernel exit", async () => {
  // given an established bridge, when the interpreter exits without cleanup as on Windows TerminateProcess
  const run = await runFixtureScript(bridgeRun, "kernel-exit", 90_000)

  // then its session still owns the listener at idle, and disposal releases it
  expect(run.exit, run.stderr).toBe(0)
  expect(run.stderr).toContain("kernel exited")
  expect(JSON.parse(run.stdout)).toEqual({ bridges: 1, stillListening: 0, stillOpen: 0 })
}, 120_000)
