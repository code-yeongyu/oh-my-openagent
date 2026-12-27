import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { OmoConfigSchema } from "@oh-my-opencode/omo-config-core"
import { buildIdentityPaths, createReflectionWorktree, GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { prepareReflectionCandidateSpawn } from "./reflection-spawn-input"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

const REFUSAL = "Frontmatter validation failed: reference/brief.md: 'description' is not a safe YAML plain scalar"

/** The task a reflection child gets when the identity's park file holds `park`. */
async function taskAfter(park: string | undefined): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "reflection-spawn-input-"))
  roots.push(root)
  const paths = buildIdentityPaths(root, "agent-test")
  const repo = new GitMemoryRepo({ dir: paths.repo, agentId: "agent-test" })
  await repo.init({
    seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }],
  })
  await mkdir(paths.reflection, { recursive: true })
  if (park !== undefined) await writeFile(join(paths.reflection, "park.json"), park)
  const prepared = await prepareReflectionCandidateSpawn({
    run: { runId: "run-2", request: { trigger: "manual", conversationIds: [], snapshots: [] } },
    worktree: await createReflectionWorktree(repo, "run-2", paths.worktrees),
    mergePolicy: "auto",
    category: "quick",
    candidate: { model: "fixture/model" },
    attempt: 1,
    hardDeadlineAt: Date.now() + 60_000,
    config: OmoConfigSchema.parse({}),
    identity: { id: "agent-test", safeSlug: "agent-test", paths },
    env: {},
  })
  return await readFile(prepared.paths.prompt, "utf8")
}

const failure = (reason: string) =>
  JSON.stringify({
    version: 1,
    streak: 1,
    lastFailure: {
      runId: "run-1",
      at: "2026-12-25T10:00:00.000Z",
      fingerprint: "f",
      retryable: false,
      reason,
      detail: REFUSAL,
    },
  })

describe("a reflection run after a failed one (#17959)", () => {
  test("#given the memory checks refused the last run #when the next one starts #then its task names the refusal", async () => {
    expect(await taskAfter(failure("completion_validation"))).toContain(JSON.stringify(REFUSAL))
  })

  test.each([
    ["the last run failed for another reason", failure("supervisor_failed")],
    ["no run has failed", undefined],
    ["the park file is unreadable", "{"],
  ])("#given %s #when the next one starts #then its task names no refusal", async (_, park) => {
    expect(await taskAfter(park)).not.toContain("refused the previous run")
  })
})
