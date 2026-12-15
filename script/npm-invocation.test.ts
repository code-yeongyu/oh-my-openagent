/// <reference types="bun-types" />

import { describe, expect, onTestFinished, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type ProcessTreeResult, runProcessTree } from "../test-support/process-tree"
import { removeTreeSync } from "../test-support/remove-tree"
import { npmSpawnOptions } from "./npm-invocation.mjs"

// #16444: on a loaded Windows runner `npm pack` outran the 30 s test deadline; Bun killed only cmd.exe, npm's node
// kept the fixture as its cwd, and the cleanup failed with EBUSY. #16478: a fixed 12 s deadline of its own then
// failed a cold npm (3-5 s on an idle runner) that was merely slow under a parallel shard. The npm tree now lives
// exactly as long as the test: whatever ends the test (its last assertion, a failure, or the runner's per-test
// timeout), onTestFinished kills the whole tree, waits until it has exited, and only then removes the fixture, with
// the bounded retry for a handle Windows (antivirus, indexer) still holds for a moment after the process is gone.
// A local dry-run pack needs no registry.

describe("npm spawn options", () => {
  test("#given win32 #when npm spawn options are resolved #then a shell is requested", () => {
    // given / when
    const options = npmSpawnOptions("win32")

    // then
    expect(options).toEqual({ shell: true })
  })

  test("#given linux and darwin #when npm spawn options are resolved #then no shell is requested", () => {
    // given / when
    const linux = npmSpawnOptions("linux")
    const darwin = npmSpawnOptions("darwin")

    // then
    expect(linux).toEqual({})
    expect(darwin).toEqual({})
  })

  test("#given the current platform #when npm is spawned with these options #then npm actually runs", () => {
    // given
    const spawnNpm = () =>
      execFileSync("npm", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...npmSpawnOptions() })

    // when
    const version = spawnNpm().trim()

    // then
    expect(version).toMatch(/^\d+\.\d+\.\d+/)
  })

  test("#given a minimal package #when npm pack --dry-run --json is spawned with these options #then its stdout is parseable JSON naming that package", async () => {
    // given
    const fixture = mkdtempSync(join(tmpdir(), "omo-npm-pack-"))
    const testEnded = new AbortController()
    let run: Promise<ProcessTreeResult> | undefined
    onTestFinished(async () => {
      testEnded.abort()
      await Promise.allSettled([run])
      removeTreeSync(fixture)
    })
    writeFileSync(
      join(fixture, "package.json"),
      JSON.stringify({ name: "omo-pack-probe", version: "1.0.0", private: true }),
    )

    // when
    run = runProcessTree(
      "npm",
      ["pack", "--dry-run", "--json", "--ignore-scripts", "--offline", "--no-update-notifier"],
      {
        cwd: fixture,
        deadline: testEnded.signal,
        ...npmSpawnOptions(),
      },
    )
    const result = await run

    // then
    expect({ status: result.status, timedOut: result.timedOut, stderr: result.stderr }).toEqual({
      status: 0,
      timedOut: false,
      stderr: expect.any(String),
    })
    expect(() => JSON.parse(result.stdout)).not.toThrow()
    expect(result.stdout).toContain("omo-pack-probe")
  })
})
