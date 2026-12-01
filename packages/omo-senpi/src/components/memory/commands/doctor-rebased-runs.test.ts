import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GitMemoryRepo } from "@oh-my-opencode/memory-core"
import { describeRebasedIntegration, listRebasedIntegrations } from "@oh-my-opencode/memory-core/rebased-integrations"

import { checkRebasedIntegrations } from "./doctor-rebased-runs"
import { commitRebasedIntegration } from "./rebased-integration.test-support"

setDefaultTimeout(30_000)

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function memoryRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "doctor-rebased-runs-"))
  roots.push(root)
  const dir = join(root, "repo")
  await new GitMemoryRepo({ dir, agentId: "agent-test" }).init({
    seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }],
  })
  return dir
}

describe("checkRebasedIntegrations (#15918 condition 2)", () => {
  test("#given no run was re-applied on a replaced history #then the check is ok", async () => {
    expect(await checkRebasedIntegrations(await memoryRepo())).toMatchObject({ name: "rebased-runs", level: "ok" })
  })

  test("#given a run re-applied on a replaced history #then the check warns with its notice for the owner to review", async () => {
    // given
    const repo = await memoryRepo()
    await commitRebasedIntegration(repo, "system/learned.md")
    const [record] = await listRebasedIntegrations(repo)

    // when
    const check = await checkRebasedIntegrations(repo)

    // then
    expect(check.level).toBe("warn")
    expect(record?.files).toEqual(["system/learned.md"])
    expect(check.detail).toContain(describeRebasedIntegration(record ?? { mergeSha: "", runId: "", files: [] }))
  })
})
