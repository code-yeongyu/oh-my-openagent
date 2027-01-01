import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { REFLECTION_ORPHAN_GRACE_MS } from "@oh-my-opencode/memory-core"

import { finalizeRecordedOutcome } from "./run-finalization"
import {
  branchExists,
  cleanupFinalizationFixtures,
  finalizationFixture as fixture,
  startLedgerAfterReservation,
} from "./run-finalization.test-support"
import { reconcileReflectionRuns } from "./run-reconciliation"

const BASE = Date.parse("2026-08-11T10:01:00.000Z")
const DIRTY = "local.md"

type Item = Awaited<ReturnType<typeof fixture>>

afterEach(cleanupFinalizationFixtures)

async function holdOnDirtyParent(item: Item): Promise<void> {
  await writeFile(join(item.repo.dir, DIRTY), "uncommitted\n")
  const held = await finalizeRecordedOutcome(
    { identity: item.identity, reservation: item.store, now: () => BASE, withWriterLock: async (op) => op() },
    item.runDir,
    item.ledger,
  )
  expect(held?.integrationPending).toBeDefined()
}

function reconcileAt(item: Item, now: number) {
  return reconcileReflectionRuns({
    identity: item.identity,
    reservation: item.store,
    now: () => now,
    withWriterLock: async (operation) => operation(),
  })
}

async function expectSettledAndCleaned(item: Item, outcome: string): Promise<void> {
  expect(JSON.parse(await readFile(join(item.runDir, "final.json"), "utf8"))).toMatchObject({ outcome })
  const completions = await readdir(join(item.identity.paths.reflection, "completions"))
  expect(completions.filter((name) => name.endsWith(".json"))).toHaveLength(1)
  expect((await item.store.readState()).active).toBeUndefined()
  expect(existsSync(item.worktree.dir)).toBe(false)
  expect(await branchExists(item.repo.dir, item.worktree.branch)).toBe(false)
  expect((await item.journal.getState()).reflected_completed_steps).toBe(0)
}

describe("held reflection integration ends through the normal failure path (#15414)", () => {
  test("#given a run held by a dirty parent #when the hold bound passes and the parent is still dirty #then it settles parent_dirty and cleans up", async () => {
    // given
    const item = await startLedgerAfterReservation(await fixture(false))
    await holdOnDirtyParent(item)

    // when
    const results = await reconcileAt(item, BASE + REFLECTION_ORPHAN_GRACE_MS)

    // then
    expect(results).toEqual([{ runId: "run-1", outcome: "parent_dirty" }])
    await expectSettledAndCleaned(item, "parent_dirty")
    expect(await item.repo.status()).toContain(`?? ${DIRTY}`)
  })

  test("#given a held run #when the parent is cleaned by committing a conflicting change #then the retry settles merge_conflict and cleans up", async () => {
    // given
    const item = await startLedgerAfterReservation(await fixture(false))
    await holdOnDirtyParent(item)
    await rm(join(item.repo.dir, DIRTY))
    await writeFile(join(item.repo.dir, "system", "learned.md"), "---\ndescription: Parent\n---\nparent\n")
    await item.repo.commitWrite(["system/learned.md"], "parent learned", {
      agentId: item.identity.id,
      authorName: "Parent",
    })

    // when
    const results = await reconcileAt(item, BASE + 1)

    // then
    expect(results).toEqual([{ runId: "run-1", outcome: "merge_conflict" }])
    await expectSettledAndCleaned(item, "merge_conflict")
    expect(await item.repo.status()).toBe("")
  })
})

test("#given a damaged notice file #when a hold expires and delivery replays #then notify once", async () => {
  // given
  const item = await startLedgerAfterReservation(await fixture(false))
  await holdOnDirtyParent(item)
  const now = BASE + REFLECTION_ORPHAN_GRACE_MS
  const notice = join(item.identity.paths.reflection, "dirty-parent.json")
  await writeFile(notice, "{")
  await reconcileAt(item, now)
  // when
  const seen = await deliver(item, now, 120)
  // then
  expect(seen).toHaveLength(1)
  expect(JSON.parse(await readFile(notice, "utf8"))).toEqual({ first: item.ledger.runId })
})

async function deliver(item: Item, now: number, width = 512) {
  const { consumePendingReflectionCompletions, renderReflectionCompletionEntry, REFLECTION_COMPLETION_ENTRY_TYPE } =
    await import("./completion")
  const seen: string[] = []
  const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s }
  const live = {
    sessionId: "next",
    api: {
      appendEntry(type: string, data: unknown) {
        if (type !== REFLECTION_COMPLETION_ENTRY_TYPE) return
        const rendered = renderReflectionCompletionEntry({ data } as never, { expanded: false }, theme as never)
        if (rendered) seen.push(rendered.render(width).join(""))
      },
      registerEntryRenderer() {},
    },
  }
  for (let i = 0; i < 2; i++)
    await consumePendingReflectionCompletions(
      join(item.identity.paths.reflection, "completions"),
      item.identity.id,
      live,
      now,
    )
  return seen
}

// Both 5.1.206 and 5.1.207 staged the merge before writing the three-field marker.
for (const separate of [false, true]) {
  test.each(["dream", "stopped", "markerless", "missing", "truncated", "unreadable"])(
    "#given a legacy %s merge (separate " +
      separate +
      ") #when three sessions reconcile #then hold the exact checkout and show one actionable notice",
    async (state) => {
      // given
      const item = await startLedgerAfterReservation(await fixture(false))
      const { repo, worktree, runDir, ledger } = item
      const git = async (...args: string[]) => {
        const result = await worktree.exec.run(args, { cwd: repo.dir, timeoutMs: 30_000 })
        if (result.code) throw new Error(result.stderr)
        return result.stdout.trim()
      }
      const path = (name: string) => git("rev-parse", "--path-format=absolute", "--git-path", name)
      if (separate) {
        await git("init", "-q", "--separate-git-dir", join(item.root, "git data"))
        await git("worktree", "repair", worktree.dir)
      }
      const own = ["dream", "stopped", "markerless"].includes(state)
      const runId = own ? ledger.runId : "older"
      const head = ledger.baseSha
      await git("switch", "--detach", head)
      const base = join(repo.dir, "system/base.md")
      await writeFile(base, "---\ndescription: Base\n---\nshortened\n")
      await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-qam", "old dream")
      const tipSha = await git("rev-parse", "HEAD")
      await git("switch", "-")
      if (own) await git("-C", worktree.dir, "reset", "--hard", tipSha)
      const commonConfigPath = await path("config")
      await writeFile(
        join(runDir, "ledger.json"),
        JSON.stringify({
          ...ledger,
          commonConfigPath,
          commonConfigSnapshot: await readFile(commonConfigPath, "utf8"),
          gitFileSnapshot: await readFile(worktree.gitFilePath, "utf8"),
          ...(own && {
            kind: "dream",
            trigger: "dream",
            origin: "manual",
            finalizePhase: "validated",
            validatedTipSha: tipSha,
            validatedChangedPaths: ["system/base.md"],
          }),
        }),
      )
      const old = join(dirname(runDir), runId, "ledger.json")
      if (state === "unreadable") await mkdir(old, { recursive: true })
      if (state === "truncated") {
        await mkdir(dirname(old), { recursive: true })
        await writeFile(old, '{"kind":"reflection",')
      }
      const message = "merge(reflection): fixture\n\nOmo-Run: " + runId
      await git("merge", "--no-ff", "--no-commit", tipSha, "-m", message)
      const marker = await path("omo-stranded-reflection-merge.json")
      if (state !== "markerless") await writeFile(marker, JSON.stringify({ head, tipSha, runId }))
      if (state === "stopped") await git("merge", "--quit")
      const files = [base, marker, await path("index"), await path("MERGE_HEAD"), await path("MERGE_MSG")]
      const snapshot = async () => Promise.all(files.map((file) => (existsSync(file) ? readFile(file) : undefined)))
      const before = await snapshot()
      const seen: string[] = []
      // when
      for (const now of [BASE, BASE + REFLECTION_ORPHAN_GRACE_MS, BASE + REFLECTION_ORPHAN_GRACE_MS + 1]) {
        const results = await reconcileAt(item, now)
        if (now === BASE) expect(results).toContainEqual({ runId: ledger.runId, outcome: "parent_dirty" })
        seen.push(...(await deliver(item, now)))
        // then
        expect(await repo.head()).toBe(head)
        expect(await snapshot()).toEqual(before)
      }
      expect(seen).toHaveLength(1)
      expect(seen[0]).toContain(repo.dir)
      expect(seen[0]).toContain("git reset --merge")
      await git("reset", "--merge")
      expect(await git("status", "--porcelain")).toBe("")
    },
  )
}
