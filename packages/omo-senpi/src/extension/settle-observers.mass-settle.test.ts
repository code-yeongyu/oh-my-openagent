import { expect, test } from "bun:test"
import { mkdtemp, rename, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  TranscriptJournal,
  withLocalJournalLock,
  type AppendResult,
  type JournalLock,
  type MemoryIdentityPaths,
} from "@oh-my-opencode/memory-core"

import { FakeExtensionAPI } from "../../test-support/fake-extension-api"
import { composeOmoSenpiExtension } from "./compose"
import { createMemoryJournalWiring } from "../components/memory/journal-wiring"
import { removeTree } from "../../../../test-support/remove-tree"

// omo#14351 fault injection, narrow slice. A mass wake of ~90 sessions runs the real
// journal-wiring settle path over real journals: a delivery settling behind the storm never
// queues behind it, steady-state settles neither re-read the transcript nor rewrite state.json,
// every journal stays exactly-once, and repeated settles of one session supersede instead of
// stacking. Every property is asserted on observed events, never on wall time (#15679).

const SESSIONS = 90
// Journal size carries no assertion: every property below is structural, so it stays small.
const ROWS_PER_JOURNAL = 400
// Whole seconds, so stat() reads back exactly the mtime a journal cached for its transcript.
const PINNED_MTIME_S = 1_700_000_000

function branchEntriesFor(sessionRows: number): unknown[] {
  const entries: unknown[] = [{ type: "message", id: "seed-user", message: { role: "user", content: "seed" } }]
  for (let index = 0; index < sessionRows; index += 1) {
    entries.push({
      type: "message",
      id: `assistant-${index}`,
      message: { role: "assistant", content: [{ type: "text", text: "x".repeat(120) }] },
    })
  }
  return entries
}

function contextFor(sessionId: string, entries: readonly unknown[]): unknown {
  return { sessionManager: { getSessionId: () => sessionId, getBranch: async () => entries } }
}

// Circuit breaker only: a settle that queued behind the parked storm would never resolve at all.
const QUEUED_BEHIND_STORM_BREAKER_MS = 10_000

async function observed<T>(signal: Promise<T>, what: string): Promise<T> {
  let breaker: ReturnType<typeof setTimeout> | undefined
  const tripped = new Promise<never>((_, reject) => {
    breaker = setTimeout(
      () => reject(new Error(`waited ${QUEUED_BEHIND_STORM_BREAKER_MS} ms for ${what}, never observed`)),
      QUEUED_BEHIND_STORM_BREAKER_MS,
    )
  })
  try {
    return await Promise.race([signal, tripped])
  } finally {
    clearTimeout(breaker)
  }
}

function wiringResultOf(results: readonly unknown[]): AppendResult {
  // The journal wiring registers first; the admission recorder after it answers nothing.
  return results[0] as AppendResult
}

test("#given a 90-session storm over real steady-state journals #when a delivery probe settles behind it #then the probe is admitted while every storm settle holds its journal lock and every journal stays exactly-once", async () => {
  const transcriptsRoot = await mkdtemp(join(tmpdir(), "mass-settle-14351-"))
  const stormJournalDirs = new Set<string>()
  const allParked = Promise.withResolvers<undefined>()
  const releaseStorm = Promise.withResolvers<undefined>()
  let holdStorm = false
  let stormReleased = false
  let parkedStormSettles = 0
  const stormStateWrites: string[] = []
  // The real per-session lock, with each storm settle parked inside it once acquired: the storm is
  // provably in flight, holding every resource a settle holds, until the test releases it.
  const parkingLock: JournalLock = (lockPath, task, signal) =>
    withLocalJournalLock(
      lockPath,
      async () => {
        if (holdStorm && stormJournalDirs.has(dirname(lockPath))) {
          parkedStormSettles += 1
          if (parkedStormSettles === SESSIONS) allParked.resolve(undefined)
          await releaseStorm.promise
        }
        return task()
      },
      signal,
    )
  const createJournal = (journalDir: string) =>
    new TranscriptJournal({
      journalDir,
      lock: parkingLock,
      renameFile: async (from, to) => {
        if (holdStorm && stormJournalDirs.has(dirname(to))) stormStateWrites.push(to)
        await rename(from, to)
      },
    })
  const inFlight: Promise<unknown[]>[] = []
  try {
    const identityPaths = { transcripts: transcriptsRoot } as MemoryIdentityPaths
    const pi = new FakeExtensionAPI()
    createMemoryJournalWiring({ identityPaths, createJournal }).register(pi)

    const sessionIds = Array.from({ length: SESSIONS }, (_, index) => `session-${index}`)
    const branches = new Map(sessionIds.map((id) => [id, branchEntriesFor(ROWS_PER_JOURNAL)]))
    const settle = (id: string) =>
      pi.dispatch("agent_settled", { type: "agent_settled" }, contextFor(id, branches.get(id) ?? []))
    for (const id of sessionIds) await settle(id)

    // Steady state: each journal caches its rows under a pinned mtime, then the transcript bytes
    // become blank lines of the same length under that same mtime. A steady-state settle answers
    // from the cache with one stat (omo#14351); one that re-read the transcript would find no rows
    // and append every row again.
    for (const id of sessionIds) {
      const transcriptPath = join(transcriptsRoot, id, "transcript.jsonl")
      await utimes(transcriptPath, PINNED_MTIME_S, PINNED_MTIME_S)
      expect(wiringResultOf(await settle(id)).appended).toBe(0)
      await writeFile(transcriptPath, "\n".repeat((await stat(transcriptPath)).size))
      await utimes(transcriptPath, PINNED_MTIME_S, PINNED_MTIME_S)
      stormJournalDirs.add(join(transcriptsRoot, id))
    }

    const admissions: { parked: number; released: boolean }[] = []
    pi.on("agent_settled", async () => {
      admissions.push({ parked: parkedStormSettles, released: stormReleased })
    })

    holdStorm = true
    const stormDispatches = sessionIds.map(settle)
    inFlight.push(...stormDispatches)
    await observed(allParked.promise, "every storm settle to hold its own journal lock")
    const probeDispatch = pi.dispatch(
      "agent_settled",
      { type: "agent_settled" },
      contextFor("probe", branchEntriesFor(0)),
    )
    inFlight.push(probeDispatch)

    // The probe's own settle writes its own journal under its own lock while all 90 storm settles
    // still hold theirs: a delivery never queues behind the storm, whatever the runner's speed.
    const probeResults = await observed(probeDispatch, "the probe settle while the storm holds its locks")
    expect(wiringResultOf(probeResults)).toEqual({ appended: 1, skipped: 0 })
    expect(admissions).toEqual([{ parked: SESSIONS, released: false }])

    stormReleased = true
    releaseStorm.resolve(undefined)
    const results = await Promise.all(stormDispatches)
    expect(results.map((result) => wiringResultOf(result).appended)).toEqual(sessionIds.map(() => 0))
    expect(stormStateWrites).toEqual([])

    expect(wiringResultOf(await settle("session-0")).skipped).toBeGreaterThan(0)
  } finally {
    // Every settle finishes before its fixture goes: a failed assertion above must never leave
    // settles writing into removed journals as unhandled errors in later tests (#15679).
    releaseStorm.resolve(undefined)
    await Promise.allSettled(inFlight)
    await removeTree(transcriptsRoot, { maxRetries: 10, retryDelay: 200 })
  }
})

test("#given repeated settles of one session through the observer seam #when a newer settle replaces an in-flight one #then only the newest completes and the superseded are skipped and logged", async () => {
  const pi = new FakeExtensionAPI()
  const seenTurns: number[] = []
  const skipLogs: unknown[] = []
  await composeOmoSenpiExtension(
    [
      {
        name: "supersede",
        register(api) {
          api.on(
            "agent_settled",
            async (payload, _ctx, observer) => {
              for (let phase = 0; phase < 3; phase += 1) {
                await new Promise((resolve) => setImmediate(resolve))
                observer?.signal.throwIfAborted()
              }
              seenTurns.push((payload as { turn: number }).turn)
            },
            { hookLabel: "supersede.work" },
          )
        },
      },
    ],
    {
      logger: {
        info() {},
        error() {},
        warn: (_message, details) => {
          if ((details as { stage?: string } | undefined)?.stage === "superseded") skipLogs.push(details)
        },
      },
    },
  )(pi)

  const dispatches = [1, 2, 3].map((turn) =>
    pi.dispatch("agent_settled", { type: "agent_settled", turn }, contextFor(`supersede-session`, [])),
  )
  const results = await Promise.all(dispatches)

  expect(seenTurns).toEqual([3])
  const flat = results.flat()
  expect(flat.every((result) => !(result instanceof Error))).toBe(true)
  expect(skipLogs).toHaveLength(2)
  await pi.dispatch("session_shutdown", {})
})
