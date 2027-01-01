import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  GitMemoryRepo,
  ReflectionReservationStore,
  TranscriptJournal,
  buildIdentityPaths,
  createNodeGitExec,
  createReflectionWorktree,
  integrateValidatedReflection,
  validateCompletion,
  type DreamOrigin,
  type MemoryIdentity,
} from "@oh-my-opencode/memory-core"

import { writeRunJsonAtomic } from "./run-artifacts"
import type { ReservationRunLedger } from "./reservation-run-ledger"
import { CHILD_CONFINEMENT_LOADED_FILENAME } from "./child-write-confinement"

const roots: string[] = []

export async function cleanupFinalizationFixtures(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
}

/** A targeted dream run instead of the default reflection: extra seed notes, the model's own commits, its target. */
export interface TargetedDreamSetup {
  readonly seedFiles: Readonly<Record<string, string>>
  readonly preparedRepo?: string
  /** Absent for a dream over the whole memory. */
  readonly targetDoc?: string
  readonly commit: (worktreeDir: string) => Promise<void>
  /** Reserves the run as an idle dream, so that settling it writes the dream state an automatic dream reads. */
  readonly automatic?: true
  /** The run's first check is the one a version before the lost-text rule made. */
  readonly checkedBy?: "reflection"
}

/** A run whose child has ended and that nothing has checked yet: reserved, its worktree committed, its outcome recorded. */
export async function recordedRun(dream?: TargetedDreamSetup, origin?: DreamOrigin) {
  const root = await mkdtemp(join(tmpdir(), "run-finalization-"))
  roots.push(root)
  const identity: MemoryIdentity = {
    id: "agent-test",
    safeSlug: "agent-test",
    paths: buildIdentityPaths(root, "agent-test"),
  }
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  if (dream?.preparedRepo !== undefined) await cp(dream.preparedRepo, repo.dir, { recursive: true })
  else {
    await repo.init({
      seedFiles: [
        { relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" },
        ...Object.entries(dream?.seedFiles ?? {}).map(([relativePath, content]) => ({ relativePath, content })),
      ],
    })
  }
  const journal = new TranscriptJournal({ journalDir: join(identity.paths.transcripts, "conversation-a") })
  await journal.reconcile([{ kind: "assistant", messageId: "assistant-1", textBlocks: ["remember"] }])
  const store = new ReflectionReservationStore({
    identity,
    config: { stepCount: 1, onCompaction: true },
    getJournal: async () => journal,
    createRunId: () => "run-1",
  })
  const snapshot = await journal.captureReflectionSnapshot()
  if (snapshot === null) throw new Error("expected snapshot")
  const dreamOrigin = origin ?? (dream?.automatic === true ? ("idle" as const) : undefined)
  const reserved = await store.tryReserve({
    ...(dreamOrigin ? { trigger: "dream" as const, origin: dreamOrigin } : { trigger: "step-count" as const }),
    conversationIds: ["conversation-a"],
    snapshots: [{ conversationId: "conversation-a", snapshot }],
  })
  if (reserved.status !== "active") throw new Error("Expected an active reservation")
  const worktree = await createReflectionWorktree(repo, reserved.run.runId, identity.paths.worktrees)
  if (dream === undefined) {
    await mkdir(join(worktree.dir, "system"), { recursive: true })
    await writeFile(join(worktree.dir, "system", "learned.md"), "---\ndescription: Learned\n---\nlearned\n")
    const childRepo = new GitMemoryRepo({ dir: worktree.dir, agentId: identity.id })
    await childRepo.commitWrite(["system/learned.md"], "reflection learned", {
      agentId: identity.id,
      authorName: "Reflection Agent",
    })
  } else {
    await dream.commit(worktree.dir)
  }
  const runDir = join(identity.paths.reflection, "runs", reserved.run.runId)
  await mkdir(runDir, { recursive: true })
  await writeFile(join(runDir, CHILD_CONFINEMENT_LOADED_FILENAME), "")
  const ledger: ReservationRunLedger = {
    version: 1,
    runId: reserved.run.runId,
    attempt: 1,
    category: "quick",
    conversationIds: ["conversation-a"],
    model: "fixture/model",
    ...(dream === undefined
      ? { kind: "reflection" as const, trigger: "step-count" as const }
      : {
          kind: "dream" as const,
          trigger: "dream" as const,
          origin: dream.automatic === true ? ("idle" as const) : ("manual" as const),
          ...(dream.targetDoc === undefined ? {} : { targetDoc: dream.targetDoc }),
        }),
    startedAt: "2026-08-11T10:00:00.000Z",
    hardDeadlineAt: 1,
    terminationGraceMs: 1,
    deadlineAt: 2,
    mergePolicy: "auto",
    worktreeDir: worktree.dir,
    worktreeBranch: worktree.branch,
    baseSha: worktree.baseSha,
    gitFilePath: worktree.gitFilePath,
    gitFileSnapshot: worktree.gitFileSnapshot,
    commonConfigPath: worktree.commonConfigPath,
    commonConfigSnapshot: worktree.commonConfigSnapshot,
  }
  await writeRunJsonAtomic(join(runDir, "ledger.json"), ledger)
  await writeRunJsonAtomic(join(runDir, "outcome.json"), {
    version: 1,
    runId: reserved.run.runId,
    attempt: 1,
    finishedAt: "2026-08-11T10:00:30.000Z",
    childExit: { code: 0, signal: null },
    timedOut: false,
  })
  return { root, identity, repo, journal, store, worktree, runDir, ledger }
}

/** A settled reflection run: committed worktree, published outcome, and (by default) a landed merge. */
export async function finalizationFixture(integrate = true, dream?: TargetedDreamSetup, origin?: DreamOrigin) {
  const run = await recordedRun(dream, origin)
  const { worktree } = run
  const validation = await validateCompletion(worktree, worktree.baseSha, worktree.exec, {
    kind: dream === undefined || dream.checkedBy === "reflection" ? "reflection" : "dream",
  })
  // A dream whose every note is put back is a result too: the finalization under test settles it.
  if (validation.status !== "valid" && (dream === undefined || validation.status !== "no_changes")) {
    throw new Error(`expected valid worktree: ${validation.status}`)
  }
  if (integrate) {
    if (validation.status !== "valid") throw new Error("nothing to integrate")
    const integrated = await integrateValidatedReflection(worktree, {
      mode: "auto",
      runId: run.ledger.runId,
      summary: "step-count run-1",
      validated: { tipSha: validation.tipSha, changedPaths: validation.changedPaths },
      withWriterLock: async (operation) => operation(),
    })
    if (integrated.outcome !== "merged") throw new Error(`expected a landed merge: ${integrated.outcome}`)
  }
  return { ...run, validation }
}

/** A real run starts after its reservation; reconciliation skips an older ledger as a retired generation. */
export async function startLedgerAfterReservation(item: Awaited<ReturnType<typeof finalizationFixture>>) {
  const ledger: ReservationRunLedger = { ...item.ledger, startedAt: new Date().toISOString() }
  await writeRunJsonAtomic(join(item.runDir, "ledger.json"), ledger)
  return { ...item, ledger }
}

export async function branchExists(repoDir: string, branch: string): Promise<boolean> {
  const ref = await createNodeGitExec().run(["show-ref", "--verify", `refs/heads/${branch}`], {
    cwd: repoDir,
    timeoutMs: 30_000,
  })
  return ref.code === 0
}

export async function runReceiptCount(repoDir: string): Promise<number> {
  const log = await createNodeGitExec().run(["log", "--format=%B%x00"], { cwd: repoDir, timeoutMs: 30_000 })
  return log.stdout.split("\0").filter((body) => body.includes("Omo-Run: run-1")).length
}
