import { afterEach, beforeAll, expect, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { cleanupReflectionWorktree, integrateValidatedReflection } from "@oh-my-opencode/memory-core"
import * as trees from "./reservation-run-ledger"
import { updateRunLedger } from "./run-artifacts"
import { pending } from "./run-dream-disabled.test-support"
import { finalizeRecordedOutcome } from "./run-finalization"
import { cleanupFinalizationFixtures, runReceiptCount } from "./run-finalization.test-support"

afterEach(cleanupFinalizationFixtures)

async function switchAt(stop: number, crash: boolean) {
  const item = await pending("idle")
  const { runtime, store, identity, repo, ledger, runDir } = item
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo.dir, encoding: "utf8" }).trim()
  const active = (await store.readState()).active
  if (!active) throw Error("Missing active dream")
  const queued = await runtime.store.tryReserve({ ...active.request, origin: "manual" })
  if (queued.status !== "pending") throw Error("Expected a waiting manual dream")
  const index = join(repo.dir, ".git/index")
  const before = await readFile(index)
  const launched: string[] = []
  let step = 0
  const trace: boolean[] = []
  let saving = false
  let head: string | undefined
  const context = {
    identity,
    reservation: store,
    now: Date.now,
    automaticDream: runtime.runner.automaticDream,
    launch: (run: { runId: string }) => launched.push(run.runId),
    withWriterLock: async <T>(operation: () => Promise<T>) => {
      saving = true
      return operation()
    },
  }
  const original = trees.worktreeFromLedger
  const tree = spyOn(trees, "worktreeFromLedger").mockImplementation((...args) => ({
    ...original(...args),
    afterPublicationWrite() {
      if (!saving) return
      if (stop === 0) {
        trace.push(git("rev-parse", "HEAD") !== ledger.baseSha)
        return
      }
      if (++step !== stop) return
      head = git("rev-parse", "HEAD")
      item.disable()
      if (crash) throw Error("Interrupted save")
    },
  }))
  try {
    await finalizeRecordedOutcome(context, runDir, ledger)
  } catch (error) {
    if (!crash || !head || !(error instanceof Error) || error.message !== "Interrupted save") throw error
  } finally {
    tree.mockRestore()
  }
  if (!head) {
    // A run that is put off or dropped ends without a save and without an error. Say so here.
    if (!trace.includes(true) || !trace.includes(false)) {
      const end = await item.final().catch((error: unknown) => String(error))
      throw Error("Incomplete save trace " + JSON.stringify({ trace, saving, end }))
    }
    return trace
  }
  const landed = head !== ledger.baseSha
  const launch = spyOn(runtime.runner, "launch").mockImplementation(async (run) => {
    launched.push(run.runId)
    throw Error("Stop at dispatch")
  })
  try {
    if (crash) expect(existsSync(join(runDir, "final.json"))).toBe(false)
    await runtime.reconcile()
    await runtime.settled()
    await runtime.reconcile(undefined, { waitPolicy: "none" })
    await runtime.settled()
    expect(await item.final()).toMatchObject(
      landed ? { outcome: "merged", integrationSha: head } : { outcome: "no_changes", reason: "stale_dream" },
    )
    expect(launched).toEqual([queued.run.runId])
    expect((await store.readState()).active?.runId).toBe(queued.run.runId)
    expect(await repo.head()).toBe(head)
    if (!landed) expect(await readFile(index)).toEqual(before)
    expect(await runReceiptCount(repo.dir)).toBe(landed ? 1 : 0)
    expect(existsSync(join(repo.dir, "system/learned.md"))).toBe(landed)
    expect(existsSync(join(repo.dir, ".git/omo-reflection-publication"))).toBe(false)
    expect(existsSync(index + ".lock")).toBe(false)
    expect(git("status", "--porcelain")).toBe("")
    expect(existsSync(item.worktree.dir)).toBe(false)
    return landed
  } finally {
    launch.mockRestore()
  }
}

let writes: boolean[]
beforeAll(async () => {
  const trace = await switchAt(0, false)
  if (!Array.isArray(trace)) throw Error("Expected a trace")
  writes = trace
})

const groups = 6
for (const crash of [false, true]) {
  for (let group = 0; group < groups; group++) {
    test(`#given a switch off after each write (group ${group + 1}) #when ${crash ? "recovery resumes" : "the writer continues"} #then HEAD decides and the queue starts once`, async () => {
      expect(writes.length).toBeGreaterThan(group)
      for (let i = group; i < writes.length; i += groups) expect(await switchAt(i + 1, crash)).toBe(writes[i])
    })
  }
}

for (const step of ["foreign lock", "manual", "legacy receipt", "checkpoint"] as const) {
  test(`#given a publication stopped at ${step} #when automatic dreams are off #then finish only a landed save and settle once`, async () => {
    const { repo, runtime, worktree, validation, ledger, store, runDir, final, disable } = await pending(
      step === "manual" || step === "legacy receipt" ? "manual" : "idle",
    )
    const lock = join(repo.dir, ".git/index.lock")
    const marker = join(repo.dir, ".git/omo-reflection-publication")
    const note = join(repo.dir, "system/learned.md")
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo.dir, encoding: "utf8" }).trim()
    await expect(
      integrateValidatedReflection(
        {
          ...worktree,
          afterPublicationWrite() {
            if (existsSync(lock) && git("rev-parse", "HEAD") !== ledger.baseSha) throw Error("stopped")
          },
        },
        {
          mode: "auto",
          runId: ledger.runId,
          summary: "tidy notes",
          validated: validation,
          withWriterLock: (operation) => operation(),
        },
      ),
    ).rejects.toThrow("stopped")
    disable()
    const head = await repo.head()
    expect(existsSync(marker) && existsSync(lock)).toBe(true)
    expect(existsSync(note)).toBe(false)
    const path = join(runDir, "ledger.json")
    if (step === "checkpoint") await updateRunLedger(path, { finalizeOutcome: "merged", integrationSha: head })
    if (step === "legacy receipt") {
      await updateRunLedger(path, {
        validatedTipSha: undefined,
        validatedChangedPaths: undefined,
        finalizePhase: undefined,
      })
      await cleanupReflectionWorktree(worktree)
    }
    if (step === "foreign lock") {
      await rename(lock, lock + ".paused")
      await writeFile(lock, "busy")
      await runtime.reconcile(undefined, { waitPolicy: "none" })
      expect(await readFile(lock, "utf8")).toBe("busy")
      expect(existsSync(join(runDir, "final.json"))).toBe(false)
      expect((await store.readState()).active?.runId).toBe(ledger.runId)
      await rename(lock + ".paused", lock)
    }

    await runtime.reconcile()
    await runtime.reconcile(undefined, { waitPolicy: "none" })

    expect(await final()).toMatchObject({ outcome: "merged", integrationSha: head })
    expect(await repo.head()).toBe(head)
    expect(existsSync(marker) || existsSync(lock)).toBe(false)
    expect(existsSync(note)).toBe(true)
    expect(git("status", "--porcelain")).toBe("")
    expect((await store.readState()).active).toBeUndefined()
  })
}

test.each(["idle", "shutdown"] as const)(
  "#given an unfinished legacy %s merge #when dreams turn off #then hold the staged work until its owner resolves it",
  async (origin) => {
    const item = await pending(origin)
    const { repo, ledger, validation, runtime, runDir } = item
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo.dir, encoding: "utf8" }).trim()
    git("merge", "--no-ff", "--no-commit", validation.tipSha, "-m", "Save\n\nOmo-Run: " + ledger.runId)
    const index = join(repo.dir, ".git/index")
    const staged = await readFile(index)
    item.disable()
    await runtime.reconcile()
    expect(existsSync(join(runDir, "final.json"))).toBe(false)
    expect(await readFile(index)).toEqual(staged)
    expect(git("rev-parse", "MERGE_HEAD")).toBe(validation.tipSha)
    git("merge", "--abort")
    await runtime.reconcile()
    expect(await item.final()).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
    expect(await repo.head()).toBe(ledger.baseSha)
  },
)
