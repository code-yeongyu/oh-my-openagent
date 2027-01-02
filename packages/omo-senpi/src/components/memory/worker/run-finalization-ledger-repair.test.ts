import { afterEach, expect, test } from "bun:test"
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  AGREEMENTS_LOG_PATH as log,
  AGREEMENTS_PATH as picture,
  compileMemoryBlock,
  renderMemoryFile,
  type GitExec,
} from "@oh-my-opencode/memory-core"
import { renderReflectionCompletionEntry } from "./completion-renderers"
import { parseReservationRunLedger } from "./reservation-run-ledger"
import { finalizeRecordedOutcome } from "./run-finalization"
import { validateChildEdits } from "./run-finalization-git"
import { cleanupFinalizationFixtures, recordedRun } from "./run-finalization.test-support"

afterEach(cleanupFinalizationFixtures)

const billing = "reference/billing.md"
const separate = "system/plan.md"
const archive = "system/archive.md"
const note = (body: string) => renderMemoryFile({ description: "Project" }, body + "\n")
const reminder = "Call finance before issuing a credit."
const original = note("Invoices are monthly.\n" + reminder)
const raw = '{"op":"add","t":1770000000000,"id":"e75739e283","text":"Ask before deploying.","scope":"global"}'
const newer = '{"op":"add","t":1770000000000,"id":"53b3b94609","text":"Review every rollback.","scope":"global"}'
const initial = raw + "\n"
const current = initial + newer + "\r\nunknown\r\n"
const latest = note("New rules")
const plan = "Release planning starts Monday."
const kept = note(plan + "\nBring the revised budget.")
const logMoveWrites = 9

async function fixture(kind: "dream" | "reflection", duplicate = false) {
  const item = await recordedRun({
    kind,
    seedFiles: {
      [billing]: original,
      [separate]: note(plan),
      ...(duplicate ? { "reference/other.md": original } : {}),
      [log]: initial,
      [picture]: note("Rules"),
    },
  })
  const { identity, store, worktree, runDir, repo } = item
  const child = (file: string) => join(worktree.dir, file)
  const ctx = { identity, reservation: store, now: () => Date.parse("2026-12-31T10:00:00Z") }
  const load = async () => parseReservationRunLedger(JSON.parse(await readFile(join(runDir, "ledger.json"), "utf8")))
  await writeFile(child(separate), kept)
  const commit = async () => {
    for (const argv of [
      ["add", "-A"],
      ["commit", "-qm", "Save proposal"],
    ]) {
      const result = await worktree.exec.run(argv, { cwd: worktree.dir, timeoutMs: 30000 })
      if (result.code) throw new Error(result.stderr)
    }
  }
  const advance = async () => {
    await writeFile(join(repo.dir, log), current)
    await writeFile(join(repo.dir, picture), latest)
    await repo.commitWrite([log, picture], "/agreements add", { agentId: identity.id, authorName: "Owner" })
  }
  const finish = async (late = false) => {
    let pending = late
    if (!late) await advance()
    const result = await finalizeRecordedOutcome(
      {
        ...ctx,
        withWriterLock: async (operation) => {
          if (pending) {
            pending = false
            await advance()
          }
          return operation()
        },
      },
      runDir,
      await load(),
    )
    expect(result?.outcome).toBe("merged")
    if (duplicate) {
      expect(await readFile(join(repo.dir, "reference/other.md"), "utf8")).toBe(original)
    }
    expect(await readFile(join(repo.dir, billing), "utf8")).toBe(original)
    expect(await readFile(join(repo.dir, separate), "utf8")).toBe(kept)
    expect(await readFile(join(repo.dir, log))).toEqual(Buffer.from(current))
    expect(await readFile(join(repo.dir, picture), "utf8")).toBe(latest)
    const prompt = await compileMemoryBlock(repo, { agentId: identity.id })
    expect(prompt).not.toContain(raw)
    expect(prompt).not.toContain(newer)
    expect((await load()).validatedChangedPaths).toEqual([separate])
    expect(result?.completion?.detail).toContain("/agreements")
    expect(await repo.status()).toBe("")
    return result?.completion
  }
  return { child, commit, finish, load, ctx, runDir, worktree, repo }
}

for (const kind of ["dream", "reflection"] as const) {
  for (const target of [log, picture]) {
    for (const change of ["line", "move", "committed move", "directory", "duplicate deletion"]) {
      test(`#given a ${kind} touching ${target} #when it proposes a ${change} #then preserve the text and land the independent note`, async () => {
        const { child, commit, finish } = await fixture(kind, change === "duplicate deletion")
        if (change === "line") {
          await writeFile(child(billing), note("Invoices are monthly."))
          await appendFile(child(target), reminder + "\n")
        } else if (change === "directory") {
          await unlink(child(target))
          await mkdir(child(target))
          await writeFile(child(target + "/draft.md"), note("Draft"))
        } else if (change === "duplicate deletion") {
          await appendFile(child(target), "update\n")
          await unlink(child(billing))
        } else {
          await rename(child(billing), child(target))
          if (change === "committed move") await commit()
        }
        await finish()
      })
    }
  }

  for (const change of ["copy", "edited rename", "parent line", "late parent line", "existing note", "reverted copy"]) {
    test(`#given a ${kind} with a log ${change} #when published #then no raw operation reaches the prompt`, async () => {
      const { child, finish, commit } = await fixture(kind)
      if (change === "edited rename") await rename(child(log), child(archive))
      await writeFile(
        child(change === "existing note" ? billing : archive),
        note(change.endsWith("parent line") ? newer : raw),
      )
      if (change === "reverted copy") {
        await commit()
        await unlink(child(archive))
        await commit()
      }
      await finish(change === "late parent line")
    })
  }

  // Each write is a case of its own: all of them in one test outlast its time limit on a slow machine.
  const interruptedAt = async (stop: number) => {
    const { child, commit, finish, load, ctx, worktree, runDir, repo } = await fixture(kind)
    await rename(child(log), child("archive.ops"))
    await commit()
    let writes = 0
    const interrupt = () => {
      if (++writes === stop) throw new Error("Interrupted")
    }
    const exec: GitExec = {
      async run(argv, options) {
        const result = await worktree.exec.run(argv, options)
        if (
          argv.some((arg) =>
            [
              "reset",
              "checkout",
              "rm",
              "restore",
              "add",
              "read-tree",
              "write-tree",
              "update-index",
              "hash-object",
              "commit-tree",
              "commit",
            ].includes(arg),
          )
        ) {
          if (argv.includes("read-tree") || argv.includes("update-index") || argv.includes("reset"))
            expect((await load()).droppedPaths).toContain(picture)
          interrupt()
        }
        return result
      },
    }
    const result = await validateChildEdits(ctx, runDir, await load(), {
      ...worktree,
      exec,
      afterPublicationWrite: interrupt,
    })
    return { result, writes, finish, repo }
  }

  for (let stop = 1; stop <= logMoveWrites; stop++) {
    test(`#given a ${kind} moving the log #when interrupted at write ${stop} #then recovery keeps the refusal and no copy`, async () => {
      const { result, writes, finish, repo } = await interruptedAt(stop)
      expect(writes).toBe(stop)
      expect(result).toMatchObject({ status: "failed", detail: "Interrupted" })
      await finish()
      expect(await Bun.file(join(repo.dir, "archive.ops")).exists()).toBe(false)
    })
  }

  test(`#given a ${kind} moving the log #when nothing interrupts it #then every write has its own case above`, async () => {
    const { result, writes } = await interruptedAt(Number.POSITIVE_INFINITY)
    expect(result.status).toBe("valid")
    expect(writes).toBe(logMoveWrites)
  })
}

test("#given the third stale dream #when it also refused an agreement edit #then both notices are visible", async () => {
  const { child, commit, ctx, repo, runDir, load } = await fixture("dream")
  await unlink(child(log))
  await appendFile(child(billing), "Draft change.\n")
  await commit()
  await writeFile(child(billing), original)
  await writeFile(join(repo.dir, billing), note("New billing policy."))
  await repo.commitWrite([billing], "Owner revises billing", { agentId: ctx.identity.id, authorName: "Owner" })
  const result = await finalizeRecordedOutcome(ctx, runDir, await load())
  expect(result?.completion?.reason).toBe("outdated_dream")
  const data = { ...result?.completion, staleDreamCount: 3 }
  const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s }
  const notice = renderReflectionCompletionEntry({ data } as never, { expanded: false }, theme as never)
    ?.render(160)
    .join("\n")
  expect(notice).toContain("try again later")
  expect(notice).toContain("/agreements")
})
