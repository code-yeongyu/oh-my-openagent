import { expect, test } from "bun:test"
import { StrandedWorktreeSwapError } from "@oh-my-opencode/memory-core"

test("#given a repository error in the main entry #when the lazy facts recovery runs #then it distinguishes manual repair from a live owner", async () => {
  // given
  const { applyFactsRecovery } = await import("#omo-memory-commands-runtime")
  const manual = new StrandedWorktreeSwapError([{ path: "system/agreements.md", reason: "ambiguous" }])
  const busy = new StrandedWorktreeSwapError([{ path: "system/agreements.md", reason: "owner-alive" }])
  // when
  const recover = (error) =>
    applyFactsRecovery(
      {
        head: async () => "base",
        statusAfterSwapRecovery: async () => {
          throw error
        },
      },
      { headBeforeApply: "base", paths: [] },
      1,
      {},
    )
  // then
  expect(await recover(manual)).toEqual({ outcome: "parent_dirty", detail: manual.message })
  await expect(recover(busy)).rejects.toBe(busy)
})

test("#given a repository error in the main entry #when the lazy planning step meets it #then the batch waits as parent_dirty", async () => {
  // given
  const { FactsPlanParentDirtyError, planFactsMutation } = await import("#omo-memory-commands-runtime")
  const kept = new StrandedWorktreeSwapError([{ path: "system/agreements.md", reason: "ambiguous" }])
  const repo = {
    head: async () => "base",
    statusAfterSwapRecovery: async () => {
      throw kept
    },
  }
  // when
  const plan = planFactsMutation(repo, { batchId: "batch", records: [] }, undefined)
  // then
  await expect(plan).rejects.toThrow(FactsPlanParentDirtyError)
})
