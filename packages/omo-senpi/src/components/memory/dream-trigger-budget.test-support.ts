import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  createReflectionWorktree,
  GitMemoryRepo,
  ReflectionReservationStore,
  TranscriptJournal,
} from "@oh-my-opencode/memory-core"
import { fixture, NOW_MS, triggerSettings } from "./dream-trigger.test-support"
import { fireDream } from "./dream-trigger-fire"
import { CHILD_CONFINEMENT_LOADED_FILENAME } from "./worker/child-write-confinement"
import { writeRunJsonAtomic } from "./worker/run-artifacts"
import { finalizeRecordedOutcome } from "./worker/run-finalization"
import type { ReservationRunLedger } from "./worker/reservation-run-ledger"

export function note(size: number): string {
  return `---\ndescription: Note\n---\n${"a".repeat(size)}\n`
}

export async function budgetFixture() {
  let time = NOW_MS
  const now = () => time
  const { identity, session, launches } = await fixture({
    conversationText: null,
    lastDreamAt: new Date(time - 7_200_000).toISOString(),
  })
  const { paths } = identity
  const repo = new GitMemoryRepo({ dir: paths.repo, agentId: identity.id })
  await repo.init({
    seedFiles: [100, 400, 200, 300].map((size) => ({ relativePath: `system/${size}.md`, content: note(size) })),
  })
  const journal = new TranscriptJournal({ journalDir: join(paths.transcripts, "pending") })
  const store = new ReflectionReservationStore({
    identity,
    config: { stepCount: 1 },
    now: () => new Date(time),
    getJournal: async () => journal,
  })
  const check = () =>
    fireDream({
      session: { ...session, store },
      origin: "pressure",
      settings: triggerSettings(),
      request: {},
      now,
      warnLaunchFailure: (error) => {
        throw error
      },
    })
  async function finish(edit?: (dir: string) => Promise<void>) {
    const active = (await store.readState()).active
    if (!active) throw new Error("expected an active dream")
    const { runId } = active
    const worktree = await createReflectionWorktree(repo, runId, paths.worktrees)
    const dir = join(paths.reflection, "runs", runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, CHILD_CONFINEMENT_LOADED_FILENAME), "")
    const ledger: ReservationRunLedger = {
      version: 1,
      runId,
      category: "quick",
      kind: "dream",
      trigger: "dream",
      origin: active.request.origin,
      conversationIds: [],
      systemTokenTarget: 240,
      systemTokenBudget: 300,
      startedAt: new Date(time).toISOString(),
      hardDeadlineAt: time + 1000,
      terminationGraceMs: 100,
      deadlineAt: time + 1100,
      mergePolicy: "auto",
      worktreeDir: worktree.dir,
      worktreeBranch: worktree.branch,
      baseSha: worktree.baseSha,
      gitFilePath: worktree.gitFilePath,
      gitFileSnapshot: worktree.gitFileSnapshot,
      commonConfigPath: worktree.commonConfigPath,
      commonConfigSnapshot: worktree.commonConfigSnapshot,
    }
    await writeRunJsonAtomic(join(dir, "ledger.json"), ledger)
    await writeRunJsonAtomic(join(dir, "outcome.json"), {
      version: 1,
      runId,
      finishedAt: new Date(time).toISOString(),
      childExit: { code: 0, signal: null },
      timedOut: false,
    })
    await edit?.(worktree.dir)
    return finalizeRecordedOutcome({ identity, reservation: store, now }, dir, ledger)
  }
  async function commit(path: string, text: string) {
    await writeFile(join(paths.repo, path), text)
    await repo.commitWrite([path], "update note", { agentId: identity.id, authorName: "Test" })
  }
  const manual = () => store.tryReserve({ trigger: "dream", origin: "manual", conversationIds: [], snapshots: [] })
  const history = join(paths.runtime, "dream", "budget-misses.json")
  const misses = async () => JSON.parse(await readFile(history, "utf8")) as { systemTree: string; shown?: boolean }[]
  const pressure = () => store.tryReserve({ trigger: "dream", origin: "pressure", conversationIds: [], snapshots: [] })
  return {
    journal,
    history,
    misses,
    pressure,
    store,
    repo,
    paths,
    check,
    finish,
    commit,
    manual,
    launches,
    advance: (hours: number) => {
      time += hours * 3_600_000
    },
  }
}
