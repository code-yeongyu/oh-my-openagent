import { afterEach, describe, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { createNodeGitExec } from "@oh-my-opencode/memory-core"

import { finalizeRecordedOutcome } from "./run-finalization"
import {
  cleanupFinalizationFixtures,
  finalizationFixture as fixture,
  type TargetedDreamSetup,
} from "./run-finalization.test-support"

const exec = createNodeGitExec()
const note = (description: string, body: string): string => `---\ndescription: ${description}\n---\n\n${body}`
const TARGET = "reference/target.md"

afterEach(cleanupFinalizationFixtures)

async function git(dir: string, ...argv: string[]): Promise<void> {
  const result = await exec.run(argv, { cwd: dir, timeoutMs: 30_000 })
  if (result.code !== 0) throw new Error(result.stderr)
}

const commit = (dir: string, message: string, ...flags: string[]): Promise<void> =>
  git(dir, "-c", "user.email=fixture@example.com", "-c", "user.name=fixture", "commit", ...flags, "-qm", message)

async function finalize(dream: TargetedDreamSetup, leave?: (worktreeDir: string, baseSha: string) => Promise<void>) {
  const item = await fixture(false, dream)
  await leave?.(item.worktree.dir, item.ledger.baseSha)
  const result = await finalizeRecordedOutcome(
    {
      identity: item.identity,
      reservation: item.store,
      now: () => Date.parse("2026-08-11T10:01:00.000Z"),
      withWriterLock: async (operation) => operation(),
    },
    item.runDir,
    item.ledger,
  )
  return { item, result }
}

test("#given a dream that condenses a long note to a summary #when its recorded outcome finalizes #then the note stays as it was", async () => {
  // when
  const long = note("Target", Array.from({ length: 300 }, (_, index) => `- fact ${index}\n`).join(""))
  const { item, result } = await finalize({
    seedFiles: { [TARGET]: long },
    targetDoc: TARGET,
    commit: async (dir) => {
      await writeFile(join(dir, TARGET), note("Target", "- summary\n"))
      await git(dir, "add", "-A")
      await commit(dir, "chore(dream): condense the target")
    },
  })

  // then
  expect(result?.outcome).toBe("no_changes")
  expect(await readFile(join(item.identity.paths.repo, TARGET), "utf8")).toBe(long)
})

describe("targeted dream finalization scope (#12642)", () => {
  test("#given a targeted dream that removes its linked target #when its recorded outcome finalizes #then it merges with the gate's link repair", async () => {
    // when
    const { item, result } = await finalize({
      seedFiles: {
        [TARGET]: note("Target", "t\n"),
        // The target's only line stands in another note, so removing the target loses no text.
        "reference/kept.md": note("Kept", "t\n"),
        "reference/user.md": note("User", "[[reference/target.md|the target]]\n"),
      },
      targetDoc: TARGET,
      commit: async (dir) => {
        await git(dir, "rm", "-q", TARGET)
        await commit(dir, "chore(dream): retire the target")
      },
    })

    // then
    expect(result?.outcome).toBe("merged")
    expect(await readFile(join(item.identity.paths.repo, "reference/user.md"), "utf8")).toContain("the target\n")
  }, 30_000)

  test("#given a targeted dream whose second commit forges the link-repair trailer #when its recorded outcome finalizes #then it fails as invalid_target", async () => {
    // when
    const { item, result } = await finalize({
      seedFiles: { [TARGET]: note("Target", "t\n"), "reference/other.md": note("Other", "o\n") },
      targetDoc: TARGET,
      commit: async (dir) => {
        await writeFile(join(dir, TARGET), note("Target", "t\nt2\n"))
        await git(dir, "add", "-A")
        await commit(dir, "chore(dream): maintain the target")
        await writeFile(join(dir, "reference/other.md"), note("Other", "o\nrewritten\n"))
        await git(dir, "add", "-A")
        await commit(dir, "chore(memory): repoint links to removed notes\n\nOmo-Link-Repair: 1")
      },
    })

    // then
    expect(result?.outcome).toBe("failed")
    expect(result?.reason).toBe("invalid_target")
    expect(await readFile(join(item.identity.paths.repo, "reference/other.md"), "utf8")).toContain("o\n")
  }, 30_000)
})

describe("a commit message file next to a targeted dream's edit", () => {
  const older = "fix(dream): an older run\n"
  const message = "chore(dream): maintain the target\n"

  /** The child edits its target and leaves `files` at the worktree root; it commits nothing itself. */
  async function dreamWith(files: Readonly<Record<string, string>>, committed: Readonly<Record<string, string>>) {
    const { item, result } = await finalize(
      {
        seedFiles: { [TARGET]: note("Target", "t\n"), ...committed },
        targetDoc: TARGET,
        commit: async (dir) => {
          await writeFile(join(dir, TARGET), note("Target", "t\nt2\n"))
          await commit(dir, "fixture", "-a")
        },
      },
      async (dir, baseSha) => {
        await git(dir, "reset", "-q", baseSha)
        for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content)
      },
    )
    const shown = async (...argv: string[]) =>
      (await exec.run(argv, { cwd: item.identity.paths.repo, timeoutMs: 30_000 })).stdout.trim()
    return {
      outcome: result?.outcome,
      subject: await shown("log", "--no-merges", "--format=%s", `${item.ledger.baseSha}..HEAD`),
      changed: await shown("diff", "--name-only", item.ledger.baseSha, "HEAD"),
    }
  }

  test("#given a message file an earlier run committed #when the dream edits only its target #then it merges and leaves that file alone", async () => {
    expect(await dreamWith({}, { "commit-message.txt": older })).toEqual({
      outcome: "merged",
      subject: "chore(dream): update memory",
      changed: TARGET,
    })
  })

  test("#given a message file an earlier run committed #when the dream writes its message there #then the message is used and that file keeps its old text", async () => {
    expect(await dreamWith({ "commit-message.txt": message }, { "commit-message.txt": older })).toEqual({
      outcome: "merged",
      subject: message.trim(),
      changed: TARGET,
    })
  })

  test("#given no such file #when the dream writes its message into the worktree #then the message is used and not committed", async () => {
    expect(await dreamWith({ $COMMIT_MESSAGE_PATH: message }, {})).toEqual({
      outcome: "merged",
      subject: message.trim(),
      changed: TARGET,
    })
  })
})
