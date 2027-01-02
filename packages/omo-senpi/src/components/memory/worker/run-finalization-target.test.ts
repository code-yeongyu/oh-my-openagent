import { afterEach, describe, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { createNodeGitExec, readMemoryReceipts } from "@oh-my-opencode/memory-core"

import { renderReflectionCompletionEntry } from "./completion-renderers"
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

function notice(data: unknown) {
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text }
  return renderReflectionCompletionEntry({ data } as never, { expanded: false }, theme as never)
    ?.render(160)
    .join("\n")
}

test("#given five restored notes #when another edit lands #then the same notice names three and counts the rest", async () => {
  const paths = ["a", "b", "c", "d", "e"].map((name) => `people/${name}.md`)
  const { result } = await finalize(
    {
      seedFiles: {
        [TARGET]: note("Target", "Ready.\n"),
        ...Object.fromEntries(paths.map((path) => [path, note("Card", "Keep this instruction for " + path + "\n")])),
      },
      targetDoc: TARGET,
      commit: async (dir) => {
        await writeFile(join(dir, TARGET), note("Target", "Ready.\nReviewed.\n"))
        await commit(dir, "fixture", "-a")
      },
    },
    async (dir) => {
      for (const path of paths) await writeFile(join(dir, path), note("Card", "Summary.\n"))
      await commit(dir, "condense the cards", "-a")
    },
  )
  expect(result?.outcome).toBe("merged")
  expect(result?.completion?.droppedCount).toBe(5)
  const message = notice(result?.completion)
  for (const path of paths.slice(0, 3)) expect(message).toContain(path)
  for (const path of paths.slice(3)) expect(message).not.toContain(path)
  expect(message).toContain("and 2 more")
})

test("#given a dream that loses 300 reference lines #when its recorded outcome finalizes #then the note survives and the drop is reported", async () => {
  // given
  const original = note("Target", Array.from({ length: 300 }, (_, index) => `- fact ${index}\n`).join(""))
  // when
  const { item, result } = await finalize(
    {
      seedFiles: { [TARGET]: original },
      targetDoc: TARGET,
      commit: async (dir) => {
        await writeFile(join(dir, TARGET), original + "- summary\n")
        await commit(dir, "fixture", "-a")
      },
    },
    // Put the lossy version through the finalizer itself, after the fixture's initial validation.
    async (dir, baseSha) => {
      await git(dir, "reset", "-q", baseSha)
      await writeFile(join(dir, TARGET), note("Target", "- summary\n"))
      await commit(dir, "chore(dream): condense the target", "-a")
    },
  )

  // then
  expect(result?.outcome).toBe("no_changes")
  expect(result?.completion?.droppedCount).toBe(1)
  expect(await readFile(join(item.identity.paths.repo, TARGET), "utf8")).toBe(original)
  expect(notice(result?.completion)).toContain(TARGET)
  expect(notice(result?.completion)).toMatch(/delete .*yourself|ask .*agent/i)
})

describe("targeted dream finalization scope (#12642)", () => {
  test("#given a targeted dream that removes a blank note #when link repair would drop the original link #then both notes survive", async () => {
    // when
    const { item, result } = await finalize({
      seedFiles: {
        [TARGET]: note("Target", ""),
        "reference/user.md": note("User", "[[reference/target.md|the target]]\n"),
      },
      targetDoc: TARGET,
      commit: async (dir) => {
        await git(dir, "rm", "-q", TARGET)
        await commit(dir, "chore(dream): retire the target")
      },
    })

    // then
    expect(result?.outcome).toBe("no_changes")
    expect(await readFile(join(item.identity.paths.repo, TARGET), "utf8")).toBe(note("Target", ""))
    expect(await readFile(join(item.identity.paths.repo, "reference/user.md"), "utf8")).toBe(
      note("User", "[[reference/target.md|the target]]\n"),
    )
  }, 30_000)

  test("#given a targeted dream that edits agreements #when it also edits another note #then the refusal names /agreements", async () => {
    const { result } = await finalize({
      seedFiles: { [TARGET]: note("Target", "Keep this.\n"), "agreements.ops": "Rules\n" },
      targetDoc: TARGET,
      commit: async (dir) => {
        await writeFile(join(dir, "agreements.ops"), "Edited rules\n")
        await writeFile(join(dir, "reference/other.md"), note("Other", "Outside target.\n"))
        await git(dir, "add", "-A")
        await commit(dir, "Review notes")
      },
    })
    expect(result?.reason).toBe("invalid_target")
    expect(notice(result?.completion)).toContain("/agreements")
  })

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

test("#given an emptied card #when the parent repairs it before committing #then a short reference cut also returns", async () => {
  const card = "people/min.md"
  const original = note("Target", "Release on Friday.\nKeep the handoff log.\n")
  const { item, result } = await finalize(
    {
      seedFiles: { [TARGET]: original, [card]: note("Card", "Check the delivery.\n") },
      targetDoc: TARGET,
      commit: async (dir) => {
        await writeFile(join(dir, TARGET), original + "Ready.\n")
        await commit(dir, "fixture", "-a")
      },
    },
    async (dir, baseSha) => {
      await git(dir, "reset", "-q", baseSha)
      await writeFile(join(dir, TARGET), note("Target", "Release on Friday.\n"))
      await writeFile(join(dir, card), "")
    },
  )
  expect(await readFile(join(item.identity.paths.repo, TARGET), "utf8")).toBe(original)
  expect(result?.outcome).toBe("no_changes")
  expect(notice(result?.completion)).toContain(TARGET)
  expect(notice(result?.completion)).toMatch(/delete .*yourself|ask .*agent/i)
  expect(notice(result?.completion)).toContain(card)
})

test("#given a validated dream checkpoint #when the owner changes a restored path #then settlement is quiet and leaves memory alone", async () => {
  const card = "people/min.md"
  const original = note("Target", "Ready.\n")
  const item = await fixture(false, {
    seedFiles: { [TARGET]: original, [card]: note("Card", "Review each report.\n") },
    targetDoc: TARGET,
    commit: async (dir) => {
      await writeFile(join(dir, TARGET), original + "Reviewed.\n")
      await writeFile(join(dir, card), note("Card", "New summary.\n"))
      await commit(dir, "Organize notes", "-a")
    },
  })
  const ledger = {
    ...item.ledger,
    finalizePhase: "validated",
    validatedTipSha: item.validation.tipSha,
    validatedChangedPaths: item.validation.changedPaths,
    droppedCount: 1,
    droppedPaths: [card],
  }
  await writeFile(join(item.runDir, "ledger.json"), JSON.stringify(ledger))
  const parent = item.identity.paths.repo
  const result = await finalizeRecordedOutcome(
    {
      identity: item.identity,
      reservation: item.store,
      now: () => Date.parse("2026-08-11T10:01:00.000Z"),
      withWriterLock: async (operation) => {
        await writeFile(join(parent, card), note("Card", "Skip review.\n"))
        await commit(parent, "Owner changes the instruction", "-a")
        return operation()
      },
    },
    item.runDir,
    item.ledger,
  )
  expect(await readFile(join(parent, TARGET), "utf8")).toBe(original)
  expect(await readFile(join(parent, card), "utf8")).toContain("Skip review.")
  expect(result?.outcome).toBe("no_changes")
  expect(result?.reason).toBe("outdated_dream")
  expect((await readMemoryReceipts(item.identity.paths.runtime, {})).receipts).toContainEqual(
    expect.objectContaining({ runId: ledger.runId, event: "no_changes", reason: "outdated_dream" }),
  )
  expect(result?.completion?.droppedCount).toBeUndefined()
  expect(notice(result?.completion)).toBeUndefined()
  expect((await item.store.readState()).active).toBeUndefined()
})

test("#given a card emptied before commit #when the owner edits its other copy #then a dream cannot merge even an independent edit", async () => {
  const card = "people/min.md"
  const other = "reference/other.md"
  const duplicate = note("Rule", "Review each report.\n")
  const original = note("Target", "Ready.\n")
  const item = await fixture(false, {
    seedFiles: { [TARGET]: original, [card]: duplicate, [other]: duplicate },
    targetDoc: TARGET,
    commit: async (dir) => {
      await writeFile(join(dir, TARGET), original + "Reviewed.\n")
      await commit(dir, "Organize notes", "-a")
    },
  })
  await writeFile(join(item.worktree.dir, card), "")
  const parent = item.identity.paths.repo
  await writeFile(join(parent, other), note("Rule", "Review only if asked.\n"))
  await commit(parent, "Owner edits another copy of the rule", "-a")
  const result = await finalizeRecordedOutcome(
    {
      identity: item.identity,
      reservation: item.store,
      now: () => Date.parse("2026-08-11T10:01:00.000Z"),
    },
    item.runDir,
    item.ledger,
  )
  expect(result?.reason).toBe("outdated_dream")
  expect(await readFile(join(parent, TARGET), "utf8")).toBe(original)
  expect(notice(result?.completion)).toBeUndefined()
})
