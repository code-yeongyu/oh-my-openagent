import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { describeRebasedIntegration, listRebasedIntegrations } from "./rebased-integrations"
import {
  cleanupBaseReplacedFixtures,
  git,
  integrate,
  replaceHistory,
  validatedDream,
} from "./worktree-integration-base-replaced.test-support"

setDefaultTimeout(30_000)

afterEach(cleanupBaseReplacedFixtures)

describe("listRebasedIntegrations (#15918 condition 2)", () => {
  it("#given a run re-applied on top of a replaced history #when listed #then its merge, run and files are reported", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    await replaceHistory(parentDir, { write: { "memory.md": "base\n" } })
    const landed = await integrate(worktree, validated)

    // when
    const listed = await listRebasedIntegrations(parentDir)

    // then
    expect(listed).toEqual([{ mergeSha: landed.integrationSha ?? "", runId: "run-replaced", files: ["learned.md"] }])
    const notice = describeRebasedIntegration(listed[0] ?? { mergeSha: "", runId: "", files: [] })
    expect(notice).toContain("learned.md")
    expect(notice).toContain((landed.integrationSha ?? "").slice(0, 10))
  })

  it("#given only ordinary merges #when listed #then nothing is reported", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    expect((await integrate(worktree, validated)).outcome).toBe("merged")

    // when / then
    expect(await listRebasedIntegrations(parentDir)).toEqual([])
    expect(await git(parentDir, ["rev-list", "--count", "HEAD"])).not.toBe("0")
  })
})
