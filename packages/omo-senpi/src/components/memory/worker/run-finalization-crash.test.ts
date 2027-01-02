import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import {
  GitMemoryRepo,
  cleanupReflectionWorktree,
  createNodeGitExec,
  parseMemoryFile,
  renderMemoryFile,
} from "@oh-my-opencode/memory-core"

import { estimateSystemTokens } from "../commands/tokens"
import { readReflectionCompletion } from "./completion-records"
import { finalizeRecordedOutcome } from "./run-finalization"
import { writeRunJsonAtomic } from "./run-artifacts"
import {
  cleanupFinalizationFixtures,
  finalizationFixture as fixture,
  runReceiptCount as receiptCount,
} from "./run-finalization.test-support"
import type { ReservationRunLedger } from "./reservation-run-ledger"

afterEach(cleanupFinalizationFixtures)

describe("reflection finalization crash recovery", () => {
  test("#given a secret-bearing tip with an oversized description #when finalized #then the note is dropped, nothing lands, and no exception escapes", async () => {
    const item = await fixture(false)
    const warnings: Readonly<Record<string, unknown>>[] = []
    const at = "2026-08-11T09:59:00.000Z"
    const park = {
      version: 1,
      streak: 1,
      firstFailureAt: at,
      parkedAt: at,
      lastFailure: { runId: "prior", fingerprint: "child_exit:prior", at, retryable: false, definitive: true },
    }
    await writeRunJsonAtomic(join(item.identity.paths.reflection, "park.json"), park)
    const priorPark = await item.store.readPark()
    expect(priorPark.streak).toBe(1)
    await writeFile(
      join(item.worktree.dir, "system/learned.md"),
      renderMemoryFile({ description: `${"summary ".repeat(139)}ending` }, "token=synthetic-fixture-value\n"),
    )
    // Maintenance children use normal git; the completion gate screens their full history.
    const exec = createNodeGitExec()
    for (const argv of [
      ["add", "--", "system/learned.md"],
      [
        "-c",
        "user.name=Reflection Agent",
        "-c",
        "user.email=fixture@omo.local",
        "commit",
        "-m",
        "reflection expanded summary",
      ],
    ]) {
      const result = await exec.run(argv, { cwd: item.worktree.dir, timeoutMs: 30_000 })
      if (result.code !== 0) throw new Error(result.stderr)
    }

    const result = await finalizeRecordedOutcome(
      {
        identity: item.identity,
        reservation: item.store,
        now: () => Date.parse("2026-08-11T10:01:00.000Z"),
        withWriterLock: async (operation) => operation(),
        warn: (_message, fields) => {
          warnings.push(fields)
        },
      },
      item.runDir,
      item.ledger,
    )

    // The run's only entry is invalid, so the gate drops it and the run settles with nothing to merge (#10528).
    expect(result).toMatchObject({ outcome: "no_changes" })
    expect(result?.detail).toContain("Dropped 1 invalid memory entry: system/learned.md")
    expect(result?.detail).not.toContain("synthetic-fixture-value")
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.error).toContain("secret-like content")
    expect(JSON.parse(await readFile(join(item.runDir, "final.json"), "utf8"))).toMatchObject({ outcome: "no_changes" })
    expect((await item.store.readState()).active).toBeUndefined()
    // git grep exits 1 for "not found"; any other code is a git error, not proof.
    const landed = await createNodeGitExec().run(["grep", "-q", "synthetic-fixture-value", "HEAD"], {
      cwd: item.worktree.parent.dir,
      timeoutMs: 30_000,
    })
    expect(landed.code).toBe(1)
    // The refused run still advances the cursor, so this conversation is not replayed into the same refusal.
    expect((await item.journal.getState()).reflected_completed_steps).toBe(1)
    const completionsDir = join(item.identity.paths.reflection, "completions")
    expect(await readReflectionCompletion(completionsDir, item.ledger.runId)).toMatchObject({
      outcome: "no_changes",
      droppedCount: 1,
      dropReason: "frontmatter",
    })
    expect(await item.store.readPark()).toEqual(priorPark)

    // Recreate the window after cleanup but before completion publication.
    await unlink(join(completionsDir, `${item.ledger.runId}.json`))
    await unlink(join(item.runDir, "final.json"))
    const recovered = await finalizeRecordedOutcome(
      { identity: item.identity, reservation: item.store, now: () => Date.parse("2026-08-11T10:01:00.000Z") },
      item.runDir,
      item.ledger,
    )
    expect(recovered?.completion?.droppedCount).toBe(1)
  })

  test("an empty worktree settles as an ordinary no-op and clears prior park state", async () => {
    const item = await fixture(false)
    const reset = await item.worktree.exec.run(["reset", "--hard", item.worktree.baseSha], {
      cwd: item.worktree.dir,
      timeoutMs: 30_000,
    })
    expect(reset.code).toBe(0)
    await writeRunJsonAtomic(join(item.identity.paths.reflection, "park.json"), { version: 1, streak: 1 })

    const result = await finalizeRecordedOutcome(
      { identity: item.identity, reservation: item.store, now: () => Date.parse("2026-08-11T10:01:00.000Z") },
      item.runDir,
      item.ledger,
    )

    expect(result?.completion?.outcome).toBe("no_changes")
    expect(result?.completion?.droppedCount ?? 0).toBe(0)
    expect(await item.store.readPark()).toEqual({ version: 1, streak: 0 })
    expect((await item.journal.getState()).reflected_completed_steps).toBe(1)
  })

  test("#given a committed oversized description #when the recorded outcome finalizes #then preflight runs before validation and the gate passes", async () => {
    const item = await fixture(false)
    const body = "learned\n"
    await writeFile(
      join(item.worktree.dir, "system/learned.md"),
      renderMemoryFile({ description: `${"summary ".repeat(139)}ending` }, body),
    )
    await new GitMemoryRepo({ dir: item.worktree.dir, agentId: item.identity.id }).commitWrite(
      ["system/learned.md"],
      "reflection expanded summary",
      { agentId: item.identity.id, authorName: "Reflection Agent" },
    )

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

    expect(result?.outcome).toBe("merged")
    const parsed = parseMemoryFile(await readFile(join(item.repo.dir, "system/learned.md"), "utf8"))
    expect(parsed.frontmatter.description).toBe(`${"summary ".repeat(127)}summary…`)
    expect(parsed.body).toBe(body)
    expect((await item.journal.getState()).reflected_completed_steps).toBe(1)
  })

  test("#given integration landed before its checkpoint #when finalization retries #then receipt recovery settles exactly once", async () => {
    // given
    const item = await fixture()

    // when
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

    // then
    expect(result?.outcome).toBe("merged")
    expect(await receiptCount(item.repo.dir)).toBe(1)
    expect((await item.journal.getState()).reflected_completed_steps).toBe(1)
    expect(JSON.parse(await readFile(join(item.runDir, "final.json"), "utf8"))).toMatchObject({
      outcome: "merged",
    })
  }, 30_000)

  test("#given merge cleanup and settlement completed before final publication #when retried #then completion and final repair without duplicate settlement", async () => {
    // given
    const item = await fixture()
    expect(await cleanupReflectionWorktree(item.worktree)).toEqual({
      worktreeRemoved: true,
      branchRemoved: true,
    })
    await item.store.complete(item.ledger.runId, "merged")

    // when
    const result = await finalizeRecordedOutcome(
      {
        identity: item.identity,
        reservation: item.store,
        now: () => Date.parse("2026-08-11T10:01:00.000Z"),
      },
      item.runDir,
      item.ledger,
    )

    // then
    expect(result?.outcome).toBe("merged")
    expect(await receiptCount(item.repo.dir)).toBe(1)
    expect((await item.journal.getState()).reflected_completed_steps).toBe(1)
    expect(
      JSON.parse(await readFile(join(item.identity.paths.reflection, "completions", "run-1.json"), "utf8")),
    ).toMatchObject({ outcome: "merged" })
  }, 30_000)

  test("#given a pressure dream targeting 240 tokens #when removing only Stop. takes system/ from 241 to 239 #then keep the instruction and report the missed target", async () => {
    const path = "system/work.md"
    // Keep the projection just over the target with the final six bytes, just under it without them.
    const proposed = renderMemoryFile(
      { description: "Work" },
      "Review every draft.\n".repeat(35) + "Check the final copy.\n",
    )
    const original = proposed + "Stop.\n"
    const item = await fixture(false, {
      kind: "reflection",
      seedFiles: { [path]: original },
      async commit(dir) {
        await writeFile(join(dir, path), proposed)
        const child = new GitMemoryRepo({ dir, agentId: "agent-test" })
        await child.commitWrite([path], "Bring system memory below 240 tokens", {
          agentId: "agent-test",
          authorName: "Dream Agent",
        })
      },
    })
    const ledger: ReservationRunLedger = {
      ...item.ledger,
      kind: "dream",
      trigger: "dream",
      origin: "pressure",
      systemTokenBudget: 300,
      systemTokenTarget: 240,
    }
    await writeRunJsonAtomic(join(item.runDir, "ledger.json"), ledger)
    expect((await estimateSystemTokens(item.repo.dir)).totalTokens).toBe(241)
    expect((await estimateSystemTokens(item.worktree.dir)).totalTokens).toBe(239)
    const result = await finalizeRecordedOutcome(
      {
        identity: item.identity,
        reservation: item.store,
        now: () => Date.parse("2026-08-11T10:01:00.000Z"),
        withWriterLock: async (operation) => operation(),
      },
      item.runDir,
      ledger,
    )
    expect({
      outcome: result?.outcome,
      content: await readFile(join(item.repo.dir, path), "utf8"),
      tokens: (await estimateSystemTokens(item.repo.dir)).totalTokens,
    }).toEqual({ outcome: "no_changes", content: original, tokens: 241 })
    expect(await item.repo.head()).toBe(ledger.baseSha)
    expect(result?.completion).toMatchObject({
      outcome: "no_changes",
      reason: "budget_not_met",
      droppedCount: 1,
      droppedPaths: [path],
    })
  })

  test("#given a pressure dream merges above its token target #when finalization validates committed system memory #then the merge records a budget_not_met warning", async () => {
    const item = await fixture(false)
    await writeFile(
      join(item.worktree.dir, "system", "learned.md"),
      `---\ndescription: Learned\n---\n${"L".repeat(400)}`,
    )
    const childRepo = new GitMemoryRepo({ dir: item.worktree.dir, agentId: item.identity.id })
    await childRepo.commitWrite(["system/learned.md"], "dream retained too much", {
      agentId: item.identity.id,
      authorName: "Dream Agent",
    })
    const dreamLedger: ReservationRunLedger = {
      ...item.ledger,
      kind: "dream",
      trigger: "dream",
      origin: "pressure",
      systemTokenBudget: 100,
      systemTokenTarget: 80,
    }
    await writeRunJsonAtomic(join(item.runDir, "ledger.json"), dreamLedger)

    const result = await finalizeRecordedOutcome(
      {
        identity: item.identity,
        reservation: item.store,
        now: () => Date.parse("2026-08-11T10:01:00.000Z"),
        withWriterLock: async (operation) => operation(),
      },
      item.runDir,
      dreamLedger,
    )

    expect(result).toMatchObject({
      outcome: "merged",
      reason: "budget_not_met",
      detail: "Committed system/ estimate is 162 tokens; pressure dream target is below 80 tokens",
    })
    expect(result?.completion).toMatchObject({ outcome: "merged", reason: "budget_not_met" })
  }, 30_000)

  test("#given a pressure dream that commits nothing while system/ is above target #when finalized #then no_changes still records budget_not_met (#15054)", async () => {
    const item = await fixture(false)
    const reset = await createNodeGitExec().run(["reset", "-q", "--hard", item.ledger.baseSha], {
      cwd: item.worktree.dir,
      timeoutMs: 30_000,
    })
    if (reset.code !== 0) throw new Error(reset.stderr)
    const dreamLedger: ReservationRunLedger = {
      ...item.ledger,
      kind: "dream",
      trigger: "dream",
      origin: "pressure",
      systemTokenBudget: 2,
      systemTokenTarget: 1,
    }
    await writeRunJsonAtomic(join(item.runDir, "ledger.json"), dreamLedger)

    const result = await finalizeRecordedOutcome(
      {
        identity: item.identity,
        reservation: item.store,
        now: () => Date.parse("2026-08-11T10:01:00.000Z"),
        withWriterLock: async (operation) => operation(),
      },
      item.runDir,
      dreamLedger,
    )

    expect(result).toMatchObject({ outcome: "no_changes", reason: "budget_not_met" })
    expect(result?.completion).toMatchObject({ outcome: "no_changes", reason: "budget_not_met" })
  })

  async function reflectInto(path: string) {
    const item = await fixture(false)
    await mkdir(join(item.worktree.dir, dirname(path)), { recursive: true })
    await writeFile(join(item.worktree.dir, path), `---\ndescription: Learned\n---\n${"L".repeat(400)}`)
    await new GitMemoryRepo({ dir: item.worktree.dir, agentId: item.identity.id }).commitWrite(
      [path],
      "reflection learned something",
      { agentId: item.identity.id, authorName: "Reflection Agent" },
    )
    const ledger: ReservationRunLedger = { ...item.ledger, systemTokenBudget: 100, systemTokenTarget: 80 }
    await writeRunJsonAtomic(join(item.runDir, "ledger.json"), ledger)
    return finalizeRecordedOutcome(
      {
        identity: item.identity,
        reservation: item.store,
        now: () => Date.parse("2026-08-11T10:01:00.000Z"),
        withWriterLock: async (operation) => operation(),
      },
      item.runDir,
      ledger,
    )
  }

  test("#given a reflection that grows system/ past its token target #when finalized #then the merge records budget_not_met (#15054)", async () => {
    expect(await reflectInto("system/learned.md")).toMatchObject({ outcome: "merged", reason: "budget_not_met" })
  })

  for (const [edit, suffix, reason] of [
    ["description only", "", undefined],
    ["body growth", "more text", "budget_not_met"],
  ] as const) {
    test(`#given a persona edit (${edit}) #when expiry falls between budget reads #then only projected growth warns`, async () => {
      const path = "system/persona.md"
      const expires = "2026-08-11T10:02Z"
      const body = "P".repeat(400)
      const item = await fixture(false, {
        kind: "reflection",
        seedFiles: { [path]: renderMemoryFile({ description: "Before", extra: { expires } }, body) },
        commit: async (dir) => {
          await writeFile(
            join(dir, path),
            renderMemoryFile({ description: "After", extra: { expires } }, body + suffix),
          )
          await new GitMemoryRepo({ dir, agentId: "agent-test" }).commitWrite([path], "edit persona", {
            agentId: "agent-test",
            authorName: "Reflection Agent",
          })
        },
      })
      const ledger: ReservationRunLedger = {
        ...item.ledger,
        systemTokenBudget: 100,
        systemTokenTarget: 80,
      }
      await writeRunJsonAtomic(join(item.runDir, "ledger.json"), ledger)
      let instant = Date.parse(expires) - 1
      const result = await finalizeRecordedOutcome(
        { identity: item.identity, reservation: item.store, now: () => instant++ },
        item.runDir,
        ledger,
      )
      expect(result?.completion?.outcome).toBe("merged")
      expect(result?.completion?.reason).toBe(reason)
    })
  }

  test("#given a reflection above target that writes only reference/ #when finalized #then no budget reason is recorded (#15054)", async () => {
    const result = await reflectInto("reference/learned.md")
    expect(result?.outcome).toBe("merged")
    expect(result?.reason).toBeUndefined()
  })

  test("#given parent_dirty was checkpointed before cleanup #when finalization retries #then the durable decision and user edit are preserved", async () => {
    // given
    const item = await fixture(false)
    await writeFile(join(item.repo.dir, "system", "base.md"), "---\ndescription: Base\n---\nuser edit\n")
    await writeRunJsonAtomic(join(item.runDir, "ledger.json"), {
      ...item.ledger,
      finalizePhase: "validated",
      validatedTipSha: item.validation.tipSha,
      validatedChangedPaths: item.validation.changedPaths,
      finalizeOutcome: "parent_dirty",
      finalizeReason: "parent_dirty",
      finalizeDetail: "parent has user changes",
    })
    await cleanupReflectionWorktree(item.worktree)

    // when
    const result = await finalizeRecordedOutcome(
      {
        identity: item.identity,
        reservation: item.store,
        now: () => Date.parse("2026-08-11T10:01:00.000Z"),
      },
      item.runDir,
      item.ledger,
    )

    // then
    expect(result?.outcome).toBe("parent_dirty")
    expect(await readFile(join(item.repo.dir, "system", "base.md"), "utf8")).toContain("user edit")
    expect(result?.completion?.detail).toBe("parent has user changes")
  }, 30_000)
})
