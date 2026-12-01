import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { createNodeGitExec, readReflectionParkFile, type ReflectionParkState } from "@oh-my-opencode/memory-core"

import { finalizeRecordedOutcome } from "./run-finalization"
import { cleanupFinalizationFixtures, finalizationFixture as fixture } from "./run-finalization.test-support"

setDefaultTimeout(30_000)

const exec = createNodeGitExec()

afterEach(cleanupFinalizationFixtures)

async function git(cwd: string, ...argv: string[]): Promise<string> {
  const result = await exec.run(argv, { cwd, timeoutMs: 30_000 })
  if (result.code !== 0) throw new Error(`git ${argv.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

const PARK_STREAK_TWO: ReflectionParkState = {
  version: 1,
  streak: 2,
  firstFailureAt: "2026-08-11T09:00:00.000Z",
  lastFailure: {
    runId: "run-0",
    at: "2026-08-11T09:30:00.000Z",
    fingerprint: "completion_validation:",
    retryable: false,
    reason: "completion_validation",
  },
}

async function replacedBaseRun(
  snapshotFiles: Readonly<Record<string, string>>,
  integrateAfterHistoryReplace?: boolean,
) {
  const item = await fixture(false)
  await writeFile(join(item.identity.paths.reflection, "park.json"), JSON.stringify(PARK_STREAK_TWO))
  const repo = item.identity.paths.repo
  for (const [path, content] of Object.entries(snapshotFiles)) {
    await writeFile(join(repo, path), content)
    await git(repo, "add", "--", path)
  }
  const snapshot = await git(repo, "commit-tree", await git(repo, "write-tree"), "-m", "memory snapshot")
  await git(repo, "reset", "-q", "--hard", snapshot)
  const result = await finalizeRecordedOutcome(
    {
      identity: item.identity,
      reservation: item.store,
      now: () => Date.parse("2026-08-11T10:01:00.000Z"),
      withWriterLock: async (operation) => operation(),
      ...(integrateAfterHistoryReplace === undefined ? {} : { integrateAfterHistoryReplace }),
    },
    item.runDir,
    item.ledger,
  )
  return { item, result, snapshot }
}

describe("finalizing a run whose base history was replaced before integration (#15918)", () => {
  test("#given the parent's history was replaced and the run's change conflicts with it #when the recorded outcome finalizes #then it ends no_changes as base_replaced and the park streak is unchanged", async () => {
    // when
    const { item, result, snapshot } = await replacedBaseRun({
      "system/learned.md": "---\ndescription: Other\n---\nother\n",
    })

    // then
    expect(result?.outcome).toBe("no_changes")
    expect(result?.reason).toBe("base_replaced")
    expect(result?.detail ?? "").not.toContain("unrelated histories")
    expect(result?.completion?.outcome).toBe("no_changes")
    expect(await git(item.identity.paths.repo, "rev-parse", "HEAD")).toBe(snapshot)
    expect(await readReflectionParkFile(item.identity.paths.reflection)).toEqual(PARK_STREAK_TWO)
  })

  test("#given the parent's history was replaced by a snapshot the run's change still applies to #when the recorded outcome finalizes #then the run merges onto the snapshot", async () => {
    // when
    const { item, result, snapshot } = await replacedBaseRun({})

    // then
    expect(result?.outcome).toBe("merged")
    expect(result?.detail ?? "").not.toContain("unrelated histories")
    await git(item.identity.paths.repo, "merge-base", "--is-ancestor", snapshot, "HEAD")
    expect(await readFile(join(item.identity.paths.repo, "system", "learned.md"), "utf8")).toContain("learned")
    expect((await readReflectionParkFile(item.identity.paths.reflection)).streak).toBe(0)
  })

  test("#given memory.integrate_after_history_replace is off #when a run that would apply finalizes after a history replacement #then it ends base_replaced and the park streak is unchanged", async () => {
    // when
    const { item, result, snapshot } = await replacedBaseRun({}, false)

    // then
    expect(result?.outcome).toBe("no_changes")
    expect(result?.reason).toBe("base_replaced")
    expect(await git(item.identity.paths.repo, "rev-parse", "HEAD")).toBe(snapshot)
    expect(await readReflectionParkFile(item.identity.paths.reflection)).toEqual(PARK_STREAK_TWO)
  })
})
