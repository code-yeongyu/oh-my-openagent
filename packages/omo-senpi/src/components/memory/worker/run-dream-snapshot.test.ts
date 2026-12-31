import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { renderMemoryFile, validateCompletion, type GitExec } from "@oh-my-opencode/memory-core"
import { finalizeRecordedOutcome } from "./run-finalization"
import { validateChildEdits } from "./run-finalization-git"
import { cleanupFinalizationFixtures, finalizationFixture } from "./run-finalization.test-support"
import { parseReservationRunLedger } from "./reservation-run-ledger"
import { settleReservationRun } from "./run-finalization-settlement"
import { renderReflectionCompletionEntry } from "./completion-renderers"
import { readLastDreamAtMs } from "../dream-trigger-gates"

afterEach(cleanupFinalizationFixtures)
const source = "reference/source.md"
const card = "people/min.md"
const sentence = "Review the complete draft every Friday."
const note = (text: string) => renderMemoryFile({ description: "Review" }, text + "\n")
const original = note("Keep this.\n" + sentence)
const invalid = "---\ndescription: One\ndescription: Two\n---\n" + sentence + "\n"
async function fixture() {
  const item = await finalizationFixture(false, {
    seedFiles: { [source]: original, [card]: note("금지"), "reference/other.md": note("Earlier entry.") },
    targetDoc: source,
    async commit(dir) {
      await writeFile(join(dir, source), original + "Next.\n")
      const result = Bun.spawnSync(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "seed"],
        { cwd: dir },
      )
      expect(result.exitCode).toBe(0)
    },
  })
  const { worktree: tree, runDir } = item
  const git = async (...argv: string[]) => {
    const result = await tree.exec.run(argv, { cwd: tree.dir, timeoutMs: 30000 })
    if (result.code) throw new Error(result.stderr)
    return result.stdout.trim()
  }
  await git("reset", "--hard", tree.baseSha)
  const ledger = { ...item.ledger, targetDoc: undefined }
  const path = join(runDir, "ledger.json")
  const save = async (fields: Record<string, unknown>) => writeFile(path, JSON.stringify({ ...ledger, ...fields }))
  await save({})
  const load = async () => parseReservationRunLedger(JSON.parse(await readFile(path, "utf8")))
  const context = { identity: item.identity, reservation: item.store, now: () => Date.parse("2026-12-31T10:00:00Z") }
  return { ...item, git, load, save, ledger, context }
}
for (const version of ["dev", "2fa689cd"]) {
  test(`#given an unlanded ${version} validated checkpoint #when recovered #then recheck the short instruction`, async () => {
    const { worktree, save, git, context, runDir, ledger, repo } = await fixture()
    await writeFile(join(worktree.dir, card), note("Summary"))
    await git("commit", "-qam", "Old proposal")
    const tip = await git("rev-parse", "HEAD")
    await save({
      finalizePhase: "validated",
      validatedTipSha: tip,
      validatedChangedPaths: [card],
      ...(version === "2fa689cd" ? { droppedCount: 1, droppedPaths: [source], dropReason: "validation" } : {}),
    })
    const result = await finalizeRecordedOutcome(context, runDir, ledger)
    expect(await readFile(join(repo.dir, card), "utf8")).toBe(note("금지"))
    expect(result?.completion?.droppedPaths).toContain(card)
    expect(result?.outcome).toBe("no_changes")
  })
}

for (const checkpoint of [false, true]) {
  test(`#given a move to a rejected card #when recovery starts ${checkpoint ? "after" : "before"} the old checkpoint #then the guide keeps the sentence`, async () => {
    // given the old validator kept the shorter guide and rejected the card
    const { worktree, git, context, runDir, repo, save, load } = await fixture()
    const other = "reference/other.md"
    await writeFile(join(worktree.dir, source), note("Keep this."))
    await writeFile(join(worktree.dir, card), invalid)
    if (checkpoint) await writeFile(join(worktree.dir, other), note("Earlier entry.\nA separate edit."))
    await git("add", "-A")
    await git("commit", "--no-verify", "-qm", "Move the Friday instruction")
    const old = await validateCompletion(worktree, worktree.baseSha, worktree.exec)
    if (old.status !== "valid") throw new Error("Expected a partially accepted move")
    expect(old.dropped?.map((entry) => entry.path)).toEqual([card])
    expect(await git("show", "HEAD:" + source)).toBe(note("Keep this.").trim())

    // when recovery stops repeatedly before integration
    if (checkpoint) {
      await save({
        finalizePhase: "validated",
        validatedTipSha: old.tipSha,
        validatedChangedPaths: old.changedPaths,
        droppedCount: 1,
        droppedPaths: [card],
      })
      const interrupted = {
        ...context,
        async withWriterLock(): Promise<never> {
          throw new Error("Stopped before integration")
        },
      }
      for (let i = 0; i < 3; i++) {
        await expect(finalizeRecordedOutcome(interrupted, runDir, await load())).rejects.toThrow(
          "Stopped before integration",
        )
      }
    }
    const result = await finalizeRecordedOutcome(context, runDir, await load())

    // then the guide and card keep their original text and independent edits can land
    expect(await readFile(join(repo.dir, source), "utf8")).toBe(original)
    expect(await readFile(join(repo.dir, card), "utf8")).toBe(note("금지"))
    expect(result?.completion?.droppedPaths).toContain(source)
    expect(result?.outcome).toBe(checkpoint ? "merged" : "no_changes")
    if (checkpoint) expect(await readFile(join(repo.dir, other), "utf8")).toBe(note("Earlier entry.\nA separate edit."))
  })
}

test("#given an interruption after removing an invalid card but before committing #then the original proposal remains authoritative", async () => {
  const { worktree, load, context, runDir, ledger, repo, git } = await fixture()
  const newCard = "people/new.md"
  await writeFile(join(worktree.dir, newCard), invalid)
  await writeFile(join(worktree.dir, source), note("Keep this."))
  await git("add", "-A")
  await git("commit", "--no-verify", "-qm", "Propose the move")
  const proposal = await git("rev-parse", "HEAD")
  const exec: GitExec = {
    async run(argv, options) {
      const result = await worktree.exec.run(argv, options)
      if ((argv.includes("rm") && argv.includes(newCard)) || argv.includes("update-index"))
        throw new Error("interrupted")
      return result
    },
  }
  const interrupted = await validateChildEdits(context, runDir, ledger, { ...worktree, exec })
  expect(interrupted.status).toBe("failed")
  const saved = await load()
  expect(saved.proposalTipSha).toBe(proposal)
  const result = await finalizeRecordedOutcome(context, runDir, saved)
  expect(await readFile(join(repo.dir, source), "utf8")).toBe(original)
  expect(result?.completion?.droppedPaths).toContain(source)
  expect(result?.completion?.droppedPaths).toContain(newCard)
})

const groups = 4
for (let group = 1; group <= groups; group++) {
  test(`#given unstaged child edits #when interrupted at each snapshot write (group ${group} of ${groups}) #then a retry reads exactly the same proposal`, async () => {
    const item = await fixture()
    const { worktree, load, context, runDir, ledger, git, save } = item
    await writeFile(join(worktree.dir, "people/new.md"), invalid)
    await writeFile(join(worktree.dir, source), note("Keep this."))
    const originalStatus = await git("status", "--porcelain")
    for (let stop = group; ; stop += groups) {
      await save({})
      let step = 0
      const exec: GitExec = {
        async run(argv, options) {
          const result = await worktree.exec.run(argv, options)
          if (
            argv.some((arg) =>
              [
                "add",
                "read-tree",
                "write-tree",
                "commit-tree",
                "commit",
                "update-index",
                "hash-object",
                "reset",
                "checkout",
                "rm",
              ].includes(arg),
            ) &&
            ++step === stop
          )
            throw new Error("interrupted")
          return result
        },
      }
      const run = () =>
        validateChildEdits(context, runDir, ledger, {
          ...worktree,
          exec,
          afterPublicationWrite() {
            if (++step === stop) throw new Error("interrupted")
          },
        })
      const result = await run().catch(() => ({ status: "failed" }))
      expect(await git("status", "--porcelain")).toBe(originalStatus)
      expect(await git("rev-parse", "HEAD")).toBe(ledger.baseSha)
      if (step < stop) {
        expect(step).toBeGreaterThan(3)
        break
      }
      expect(result.status).toBe("failed")
      const retry = await validateChildEdits(context, runDir, await load(), worktree)
      expect(retry.status).toBe("no_changes")
      expect("dropped" in retry && retry.dropped?.map((entry) => entry.path)).toContain(source)
      const saved = await load()
      expect(await git("show", saved.proposalTipSha + ":people/new.md")).toBe(invalid.trim())
    }
  })
}

test("#given consecutive outdated dreams #then the third alone draws a notice and successful work resets the count", async () => {
  const { context, ledger, runDir, save } = await fixture()
  const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s }
  const seen: number[] = []
  for (let i = 1; i <= 9; i++) {
    const runId = "stale-" + i
    await save({ runId })
    const result = await settleReservationRun(
      context,
      runDir,
      { ...ledger, runId },
      { outcome: "no_changes", ...(i === 6 ? {} : { reason: i === 3 ? "stale_dream" : "outdated_dream" }) },
    )
    if (i === 3) expect(result.completion?.staleDreamCount).toBeUndefined()
    const view = renderReflectionCompletionEntry(
      { data: result.completion } as never,
      { expanded: false },
      theme as never,
    )
    if (view?.render(120).length) seen.push(i)
  }
  expect(seen).toEqual([4, 9])
  expect(await readLastDreamAtMs(context.identity.paths.runtime)).toBe(context.now())
})

test("#given a saved proposal #when recovery still holds its launch ledger and the child files differ #then only the snapshot is validated", async () => {
  const { worktree, load, context, runDir, ledger } = await fixture()
  await writeFile(join(worktree.dir, "people/new.md"), invalid)
  await writeFile(join(worktree.dir, source), note("Keep this."))
  const first = await validateChildEdits(context, runDir, ledger, worktree)
  const saved = (await load()).proposalTipSha
  expect(first.status).toBe("no_changes")
  expect(saved).toBeDefined()
  await writeFile(join(worktree.dir, "people/new.md"), note("Replaced."))
  const retry = await validateChildEdits(context, runDir, ledger, worktree)
  expect(retry).toEqual(first)
  expect((await load()).proposalTipSha).toBe(saved)
})

test("#given a 2fa689cd soft reset and staged remainder without a refusal #then never treat that remainder as a fresh dream", async () => {
  const { worktree, context, ledger, runDir, repo, git, load } = await fixture()
  const dest = "people/new.md"
  await writeFile(join(worktree.dir, dest), invalid)
  await writeFile(join(worktree.dir, source), note("Keep this."))
  await git("add", "-A")
  await git("commit", "--no-verify", "-qm", "Move the Friday instruction")
  await git("reset", "--soft", ledger.baseSha)
  await git("rm", "-rf", "-q", "--ignore-unmatch", "--", dest)
  const result = await finalizeRecordedOutcome(context, runDir, ledger)
  expect(await readFile(join(repo.dir, source), "utf8")).toBe(original)
  expect(result?.outcome).not.toBe("merged")
  expect((await load()).proposalTipSha).toBeUndefined()
})

test("#given a file still open in an editor #when a dream lands #then the notice locates the retained save", async () => {
  const { open, readdir } = await import("node:fs/promises")
  const { worktree, context, ledger, runDir, repo } = await fixture()
  await writeFile(join(worktree.dir, source), original + "Review.\n")
  const fd = await open(join(repo.dir, source), "r+")
  const result = await finalizeRecordedOutcome(context, runDir, ledger).finally(async () => {
    await fd.write("Late editor save")
    await fd.close()
  })
  expect(result?.outcome).toBe("merged")
  expect(result?.completion).not.toHaveProperty("retainedFolder")
  const { notifyRetainedCopies } = await import("./retained-notice")
  const messages: string[] = []
  await notifyRetainedCopies(
    repo.dir,
    {
      notify(message) {
        messages.push(message)
      },
    },
    () => true,
  )
  const folder = join(".git", "omo-kept", ledger.runId)
  expect(messages.join(" ")).toContain(folder)
  const copies = (await readdir(join(repo.dir, folder), { recursive: true })).filter((p) => p.endsWith("source.md"))
  expect(copies).toHaveLength(1)
  expect(await readFile(join(repo.dir, folder, copies[0] ?? ""), "utf8")).toContain("Late editor save")
})
