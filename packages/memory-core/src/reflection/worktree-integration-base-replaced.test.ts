import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { createNodeGitExec } from "../git"
import { probeReflectionIntegration } from "./worktree-integration"
import {
  cleanupBaseReplacedFixtures,
  git,
  integrate,
  replaceHistory,
  validatedDream,
} from "./worktree-integration-base-replaced.test-support"

setDefaultTimeout(30_000)

const exec = createNodeGitExec()

afterEach(cleanupBaseReplacedFixtures)

async function isAncestorOf(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  return (await exec.run(["merge-base", "--is-ancestor", ancestor, descendant], { cwd, timeoutMs: 30_000 })).code === 0
}

describe("reflection integration after the parent's history was replaced (#15918)", () => {
  it("#given the base was replaced by an unrelated snapshot the dream still applies to #when integrating #then the dream lands on the snapshot without the old history", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    const snapshot = await replaceHistory(parentDir, { write: { "memory.md": "base\n" } })

    // when
    const result = await integrate(worktree, validated)

    // then
    expect(result.outcome).toBe("merged")
    expect(result.detail ?? "").not.toContain("unrelated histories")
    expect(await readFile(join(parentDir, "learned.md"), "utf8")).toBe("learned\n")
    expect(await isAncestorOf(parentDir, snapshot, "HEAD")).toBe(true)
    expect(await isAncestorOf(parentDir, worktree.baseSha, "HEAD")).toBe(false)
    const trailers = await git(parentDir, ["show", "-s", "--format=%(trailers:only,unfold)", "HEAD"])
    expect(trailers).toContain("Omo-Run: run-replaced")
    expect(trailers).toContain(`Omo-Rebased-From: ${validated.tipSha}`)
  })

  it("#given a rebased dream already landed #when a resumed run probes its validated tip #then it reads as integrated", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    await replaceHistory(parentDir, { write: { "memory.md": "base\n" } })
    const landed = await integrate(worktree, validated)

    // when
    const probe = await probeReflectionIntegration(worktree, {
      mode: "auto",
      runId: "run-replaced",
      validatedTipSha: validated.tipSha,
    })

    // then
    expect(probe).toEqual({ status: "integrated", evidence: "receipt", integrationSha: landed.integrationSha ?? "" })
  })

  it("#given the replaced base conflicts with the dream's change #when integrating #then it ends no_changes as base_replaced and leaves the parent untouched", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    const snapshot = await replaceHistory(parentDir, { write: { "learned.md": "already different\n" } })

    // when
    const result = await integrate(worktree, validated)

    // then
    expect(result.outcome).toBe("no_changes")
    expect(result.reason).toBe("base_replaced")
    expect(result.detail ?? "").not.toContain("unrelated histories")
    expect(await git(parentDir, ["rev-parse", "HEAD"])).toBe(snapshot)
    expect(await git(parentDir, ["status", "--porcelain"])).toBe("")
    expect(await readFile(join(parentDir, "learned.md"), "utf8")).toBe("already different\n")
  })
})
