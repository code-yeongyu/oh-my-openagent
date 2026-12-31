import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { cleanupReflectionWorktree, integrateValidatedReflection, type DreamOrigin } from "@oh-my-opencode/memory-core"
import { createMemoryIdentityContext } from "../context"
import { createIdentityRuntime } from "../identity-runtime"
import { componentContext, loadedMemoryConfig, memorySettings } from "../memory.test-support"
import { updateRunLedger } from "./run-artifacts"
import { branchExists, cleanupFinalizationFixtures, finalizationFixture } from "./run-finalization.test-support"
import { createRunnerHarness } from "./runner.test-support"
import { rmEfaultTolerant } from "../teardown.test-support"

afterEach(cleanupFinalizationFixtures)

async function pending(origin: DreamOrigin, landed = false) {
  const item = await finalizationFixture(landed)
  const { identity, runDir, validation } = item
  await updateRunLedger(join(runDir, "ledger.json"), {
    startedAt: new Date().toISOString(),
    kind: "dream",
    trigger: "dream",
    origin,
    finalizePhase: "validated",
    validatedTipSha: validation.tipSha,
    validatedChangedPaths: validation.changedPaths,
  })
  const { logger, logs } = componentContext()
  const settings = memorySettings({ agents: { [identity.id]: { dream: { enabled: false } } } })
  const runtime = createIdentityRuntime(
    createMemoryIdentityContext({
      identity: identity.id,
      identityPaths: identity.paths,
      binding: { identity: identity.id, repoPathHash: "hash", boundAt: 1 },
    }),
    {
      loadConfig: () => loadedMemoryConfig(settings),
      cwd: () => item.root,
      resolveModelRegistry: () => undefined,
      logger,
    },
  )
  return { ...item, runtime, logs, final: () => Bun.file(join(runDir, "final.json")).json() }
}

for (const origin of ["idle", "shutdown", "pressure"] as const) {
  test(`#given a pending ${origin} dream #when recovery finds dreams off for this agent #then it releases the slot and leaves the person's files and index alone`, async () => {
    const { repo, worktree, runtime, store, logs, final, ledger } = await pending(origin)
    const note = join(repo.dir, "system/base.md")
    const index = join(repo.dir, ".git/index")
    if (origin === "pressure") {
      await writeFile(note, "staged\n")
      expect(Bun.spawnSync(["git", "add", "system/base.md"], { cwd: repo.dir }).exitCode).toBe(0)
      await writeFile(note, "still typing\n")
    }
    const before = await readFile(note)
    const staged = await readFile(index)

    await runtime.reconcile(undefined, origin === "shutdown" ? { waitPolicy: "none" } : {})
    await runtime.reconcile()

    expect(await final()).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
    expect(await repo.head()).toBe(worktree.baseSha)
    expect(await readFile(index)).toEqual(staged)
    expect(await readFile(note)).toEqual(before)
    expect(existsSync(join(repo.dir, "system/learned.md"))).toBe(false)
    expect(existsSync(worktree.dir)).toBe(false)
    expect(await branchExists(repo.dir, worktree.branch)).toBe(false)
    expect((await store.readState()).active).toBeUndefined()
    expect(logs.filter((entry) => (entry.details as { runId?: string })?.runId === ledger.runId)).toHaveLength(1)
  })
}

test("#given a dream started by hand #when automatic dreams are off #then recovery publishes its work", async () => {
  const { repo, runtime, final } = await pending("manual")
  await runtime.reconcile()
  expect(await final()).toMatchObject({ outcome: "merged" })
  expect(existsSync(join(repo.dir, "system/learned.md"))).toBe(true)
})

test("#given HEAD already contains the dream #when automatic dreams are off #then recovery finishes that commit even with later edits", async () => {
  const { repo, runtime, final, store } = await pending("idle", true)
  const head = await repo.head()
  await writeFile(join(repo.dir, "system/base.md"), "later edit\n")
  await runtime.reconcile()
  expect(await final()).toMatchObject({ outcome: "merged", integrationSha: head })
  expect(await repo.head()).toBe(head)
  expect(await readFile(join(repo.dir, "system/base.md"), "utf8")).toBe("later edit\n")
  expect((await store.readState()).active).toBeUndefined()
})

test("#given a supervised dream #when the setting changes after launch #then child completion discards the proposal", async () => {
  const memory = memorySettings()
  const item = await createRunnerHarness({
    childMode: "commit",
    dream: true,
    config: { memory, categories: { quick: { model: "omo-mock/mock-1" } } },
    sandbox: (input) => {
      memory.dream.enabled = false
      return input
    },
  })
  try {
    const dir = item.identity.paths.repo
    const head = () => Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout.toString()
    const before = head()
    const result = await item.runner.launch(item.run)
    expect(result).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
    expect(head()).toBe(before)
    expect((await item.store.readState()).active).toBeUndefined()
  } finally {
    await rmEfaultTolerant(item.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

for (const step of ["before HEAD", "after HEAD", "foreign lock", "manual", "legacy receipt", "checkpoint"] as const) {
  test(`#given a publication stopped at ${step} #when automatic dreams are off #then finish only a landed save and settle once`, async () => {
    const { repo, runtime, worktree, validation, ledger, store, runDir, final } = await pending(
      step === "manual" || step === "legacy receipt" ? "manual" : "idle",
    )
    const lock = join(repo.dir, ".git/index.lock")
    const marker = join(repo.dir, ".git/omo-reflection-publication")
    const note = join(repo.dir, "system/learned.md")
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: repo.dir })
      if (result.exitCode) throw Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    const landed = step !== "before HEAD"
    await expect(
      integrateValidatedReflection(
        {
          ...worktree,
          afterPublicationWrite() {
            if (existsSync(lock) && (git("rev-parse", "HEAD") !== ledger.baseSha) === landed) throw Error("stopped")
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

    expect(await final()).toMatchObject(
      landed ? { outcome: "merged", integrationSha: head } : { outcome: "no_changes", reason: "stale_dream" },
    )
    expect(await repo.head()).toBe(head)
    expect(existsSync(marker) || existsSync(lock)).toBe(false)
    expect(existsSync(note)).toBe(landed)
    expect(git("status", "--porcelain")).toBe("")
    expect((await store.readState()).active).toBeUndefined()
  })
}
