import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  GitMemoryRepo,
  createNodeGitExec,
  readReflectionParkFile,
  ReflectionReservationStore,
} from "@oh-my-opencode/memory-core"

import { notesUnchangedSincePutBack } from "../dream-put-back-hold"
import {
  DEFAULT_DREAM_TRIGGER_SETTINGS,
  evaluateDreamGates,
  readDreamState,
  readLastDreamAtMs,
} from "../dream-trigger-gates"
import { consumePendingReflectionCompletions, renderReflectionCompletionEntry } from "./completion"
import { readReflectionHealth } from "./health"
import { updateRunLedger } from "./run-artifacts"
import { finalizeRecordedOutcome } from "./run-finalization"
import {
  branchExists,
  cleanupFinalizationFixtures,
  finalizationFixture,
  recordedRun,
  type TargetedDreamSetup,
} from "./run-finalization.test-support"
import type { RunFinalizationContext } from "./run-finalization-types"

const exec = createNodeGitExec()
const note = (body: string): string => `---\ndescription: Test note\n---\n\n${body}\n`
const GUIDE = "reference/guide.md"
const OTHER = "notes/other.md"
const CARD = "people/ann/card.md"
/** A new note of the dream with no line of an old note: left out once a note is put back, and no note "left as it was". */
const REPORT = "reference/report.md"
const guide = note("Build first.\nShip on Friday.")
const other = note("Keep this too.")
const tidied = note("Keep this too.\nA useful tidy-up.")
const DAY_MS = 24 * 3_600_000

afterEach(cleanupFinalizationFixtures)

async function git(dir: string, ...argv: string[]): Promise<string> {
  const result = await exec.run(argv, { cwd: dir, timeoutMs: 30_000 })
  if (result.code !== 0) throw new Error(result.stderr)
  return result.stdout
}

/** A dream's edits as the harness commits them: `null` deletes a note. */
const edits = (files: Readonly<Record<string, string | null>>) => async (dir: string) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    if (text === null) await rm(join(dir, path))
    else await writeFile(join(dir, path), text)
  }
  await git(dir, "add", "-A")
  await git(
    dir,
    "-c",
    "user.email=fixture@example.com",
    "-c",
    "user.name=fixture",
    "commit",
    "--no-verify",
    "-qm",
    "dream",
  )
}

/** The notes repository as a person would find it: the commit, the index, and every file's bytes. */
async function notes(dir: string) {
  const files = (await git(dir, "ls-files", "-z")).split("\0").filter(Boolean)
  return {
    head: await git(dir, "rev-parse", "HEAD"),
    index: await git(dir, "ls-files", "-s"),
    status: await git(dir, "status", "--porcelain", "--untracked-files=all"),
    files: await Promise.all(files.map(async (path) => [path, await readFile(join(dir, path), "utf8")])),
  }
}

type Fixture = Awaited<ReturnType<typeof recordedRun>> & {
  /** The earlier check, for a dream set up with `checkedBy`. */
  readonly validation?: Awaited<ReturnType<typeof finalizationFixture>>["validation"]
}

/** A reflection asked for by hand that waits behind the running dream, reserved as another session would. */
async function queueReflection(item: Fixture): Promise<string> {
  const snapshot = await item.journal.captureReflectionSnapshot()
  if (snapshot === null) throw new Error("expected a snapshot")
  // The fixture's own store gives every run the same id.
  const session = new ReflectionReservationStore({
    identity: item.identity,
    config: { stepCount: 1, onCompaction: true },
    getJournal: async () => item.journal,
    createRunId: () => "run-waiting",
  })
  const queued = await session.tryReserve({
    trigger: "manual",
    conversationIds: ["conversation-a"],
    snapshots: [{ conversationId: "conversation-a", snapshot }],
  })
  if (queued.status !== "pending") throw new Error(`expected a waiting run: ${queued.status}`)
  return queued.run.runId
}

/** Settles one dream. Only `checkedBy` runs an earlier check first: the finalization under test checks the proposal itself. */
async function run(
  dream: TargetedDreamSetup,
  before?: (item: Fixture) => Promise<void>,
  ports?: Pick<RunFinalizationContext, "automaticDream" | "launch">,
) {
  const item: Fixture =
    dream.checkedBy === undefined ? await recordedRun(dream) : await finalizationFixture(false, dream)
  await before?.(item)
  const parent = await notes(item.identity.paths.repo)
  return { ...(await settle(item, undefined, ports)), parent }
}

/** Settles a prepared run. */
async function settle(
  item: Fixture,
  before?: (item: Fixture) => Promise<void>,
  ports?: Pick<RunFinalizationContext, "automaticDream" | "launch">,
) {
  const context = {
    identity: item.identity,
    reservation: item.store,
    now: () => Date.parse("2026-08-11T10:01:00.000Z"),
    withWriterLock: async <T>(operation: () => Promise<T>) => operation(),
    ...ports,
  }
  await before?.(item)
  const result = await finalizeRecordedOutcome(context, item.runDir, item.ledger)
  return { item, context, result, paths: item.identity.paths }
}

/** The idle gate a day (or less) after the last dream, read from the real dream state and notes. */
async function idleGate(
  paths: Awaited<ReturnType<typeof run>>["paths"],
  afterMs: number,
  origin: "idle" | "manual" = "idle",
) {
  const last = await readLastDreamAtMs(paths.runtime)
  if (last === null) throw new Error("expected a dream state")
  return evaluateDreamGates(origin, DEFAULT_DREAM_TRIGGER_SETTINGS, {
    nowMs: last + afterMs,
    lastDreamAtMs: () => readLastDreamAtMs(paths.runtime),
    notesUnchangedSincePutBack: () => notesUnchangedSincePutBack(paths),
    unreflectedBytes: async () => Number.MAX_SAFE_INTEGER,
  })
}

describe("a dream that would lose text of a note", () => {
  test("#given a lossy note, a good change and a new note without old lines #when the run settles #then one note is reported as left, the good change lands, and nothing counts as a failure", async () => {
    const { item, result, paths } = await run({
      seedFiles: { [GUIDE]: guide, [OTHER]: other },
      automatic: true,
      commit: edits({ [GUIDE]: note("Build first."), [OTHER]: tidied, [REPORT]: note("The guide was shortened.") }),
    })

    expect(result).toMatchObject({ outcome: "merged", completion: { droppedCount: 1, dropReason: "lost_text" } })
    expect(await readFile(join(paths.repo, GUIDE), "utf8")).toBe(guide)
    expect(await readFile(join(paths.repo, OTHER), "utf8")).toBe(tidied)
    expect(existsSync(join(paths.repo, REPORT))).toBe(false)
    expect(existsSync(item.worktree.dir)).toBe(false)
    expect(await readReflectionHealth(join(paths.reflection, "completions"))).toMatchObject({
      streak: 0,
      allDroppedStreak: 0,
    })
    expect((await readDreamState(paths.runtime))?.put_back_at).toBe((await git(paths.repo, "rev-parse", "HEAD")).trim())
  })

  test("#given every changed note is lossy #when the run settles #then the repository is byte for byte as before and no worktree is left", async () => {
    const { item, parent, result, paths } = await run({
      seedFiles: { [GUIDE]: guide, [OTHER]: other },
      automatic: true,
      commit: edits({ [GUIDE]: note("Build first."), [OTHER]: null }),
    })

    expect(result).toMatchObject({ outcome: "no_changes", completion: { droppedCount: 2, dropReason: "lost_text" } })
    expect(result?.reason).toBeUndefined()
    expect(await notes(paths.repo)).toEqual(parent)
    expect(existsSync(item.worktree.dir)).toBe(false)
    expect(await branchExists(paths.repo, item.worktree.branch)).toBe(false)
    expect((await git(paths.repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1)
    const health = await readReflectionHealth(join(paths.reflection, "completions"))
    expect(health).toMatchObject({ streak: 0, counts: { failed: 0, timed_out: 0 } })
    expect((await readReflectionParkFile(paths.reflection)).parkedAt).toBeUndefined()
  })

  test("#given a reflection waits #when a dream of which nothing was left settles #then the hold stands and the reflection starts in the same step", async () => {
    const launched: string[] = []
    let waiting = ""
    const { item, result, paths } = await run(
      {
        seedFiles: { [GUIDE]: guide },
        automatic: true,
        commit: edits({ [GUIDE]: note("Build first.") }),
      },
      async (fixture) => {
        waiting = await queueReflection(fixture)
      },
      { launch: (next) => void launched.push(next.runId) },
    )

    expect(result).toMatchObject({ outcome: "no_changes", completion: { droppedCount: 1, dropReason: "lost_text" } })
    expect(launched).toEqual([waiting])
    expect((await item.store.readState()).active?.runId).toBe(waiting)
    expect((await readDreamState(paths.runtime))?.put_back_at).toBe((await git(paths.repo, "rev-parse", "HEAD")).trim())
  })

  test("#given such a dream settled #when a session opens twice and a reflection is due #then the person is told once and the reflection is reserved", async () => {
    const { item, paths } = await run({
      seedFiles: { [GUIDE]: guide },
      automatic: true,
      commit: edits({ [GUIDE]: note("Build first.") }),
    })
    const entries: unknown[] = []
    const live = {
      sessionId: "conversation-a",
      api: { appendEntry: (_: string, data?: unknown) => void entries.push(data), registerEntryRenderer() {} },
    }
    const completions = join(paths.reflection, "completions")
    const soonAfter = Date.parse("2026-08-11T10:02:00.000Z")

    await consumePendingReflectionCompletions(completions, item.identity.id, live, soonAfter)
    await consumePendingReflectionCompletions(completions, item.identity.id, live, soonAfter)
    await item.journal.reconcile([
      { kind: "assistant", messageId: "assistant-1", textBlocks: ["remember"] },
      { kind: "assistant", messageId: "assistant-2", textBlocks: ["more"] },
    ])
    const snapshot = await item.journal.captureReflectionSnapshot()
    if (snapshot === null) throw new Error("expected new steps")
    const reserved = await item.store.tryReserve({
      trigger: "step-count",
      conversationIds: ["conversation-a"],
      snapshots: [{ conversationId: "conversation-a", snapshot }],
    })

    expect(entries).toHaveLength(1)
    const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text }
    const notice = renderReflectionCompletionEntry({ data: entries[0] } as never, { expanded: true }, theme as never)
    const text = notice?.render(120).join("\n") ?? ""
    expect(text).toContain("1 note was left as it was")
    expect(text).not.toMatch(/error|fail|dropped/i)
    expect(reserved.status).toBe("active")
  })

  test("#given such a dream settled #when automatic dreams are considered #then the next waits for its interval and for a change in the notes", async () => {
    const { paths } = await run({
      seedFiles: { [GUIDE]: guide },
      automatic: true,
      commit: edits({ [GUIDE]: note("Build first.") }),
    })

    expect(await idleGate(paths, DAY_MS)).toEqual({ allowed: false, rejection: "too_soon" })
    expect(await idleGate(paths, DAY_MS + 1)).toEqual({ allowed: false, rejection: "unchanged_notes" })
    expect(await idleGate(paths, 7 * DAY_MS)).toEqual({ allowed: false, rejection: "unchanged_notes" })
    expect(await idleGate(paths, 1, "manual")).toEqual({ allowed: true })
    await edits({ [OTHER]: note("The person saved something.") })(paths.repo)
    expect(await idleGate(paths, DAY_MS)).toEqual({ allowed: false, rejection: "too_soon" })
    expect(await idleGate(paths, DAY_MS + 1)).toEqual({ allowed: true })
  })

  test("#given a dream that loses nothing #when it settles #then the next automatic dream waits only for its interval", async () => {
    const { result, paths } = await run({
      seedFiles: { [GUIDE]: guide },
      automatic: true,
      commit: edits({ [OTHER]: note("A useful tidy-up.") }),
    })

    expect(result?.completion?.droppedCount).toBeUndefined()
    expect(await idleGate(paths, DAY_MS + 1)).toEqual({ allowed: true })
  })
})

describe("a dream that archives old facts word for word", () => {
  test("#given 36 monthly fact notes #when the dream moves their lines into the archive and removes them #then it all lands and no note is reported as left", async () => {
    const month = (index: number) =>
      `notes/facts/${2023 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}.md`
    const line = (index: number) => `- Day 9: the return to the harbour shop cost ${index + 7}.00.`
    const months = Array.from({ length: 36 }, (_, index) => month(index))
    const archive = note(months.map((path, index) => `## ${path}\n\n${line(index)}`).join("\n\n"))
    const { result, paths } = await run({
      seedFiles: Object.fromEntries(months.map((path, index) => [path, note(line(index))])),
      automatic: true,
      commit: edits({ ...Object.fromEntries(months.map((path) => [path, null])), "ARCHIVE.md": archive }),
    })

    expect(result?.outcome).toBe("merged")
    expect(result?.completion?.droppedCount).toBeUndefined()
    expect(await readFile(join(paths.repo, "ARCHIVE.md"), "utf8")).toBe(archive)
    for (const path of months) expect(existsSync(join(paths.repo, path))).toBe(false)
    expect((await readDreamState(paths.runtime))?.put_back_at).toBeUndefined()
  })
})

describe("a dream that would lose text, dropped because dreams are off", () => {
  test.each([true, "hold"] as const)(
    "#given a lossy automatic dream #when the setting becomes %s during validation #then its journal remains available without a put-back hold",
    async (stopped) => {
      let checks = 0
      let policy: boolean | "hold" = stopped
      const { item, parent, result, paths, context } = await run(
        { seedFiles: { [GUIDE]: guide }, automatic: true, commit: edits({ [GUIDE]: note("Build first.") }) },
        undefined,
        { automaticDream: { disabled: () => (++checks === 1 ? false : policy), warnHeld() {}, logDisabled() {} } },
      )
      if (stopped === true) expect(result).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
      else expect(result).toBeUndefined()
      expect(result?.completion?.dropReason).toBeUndefined()
      expect(await notes(paths.repo)).toEqual(parent)
      expect((await item.journal.getState()).reflected_completed_steps).toBe(0)
      expect(await item.journal.captureReflectionSnapshot()).not.toBeNull()
      expect(existsSync(join(paths.runtime, "dream", "state.json"))).toBe(false)
      expect(existsSync(item.worktree.dir)).toBe(stopped === "hold")
      if (stopped === "hold") {
        policy = false
        expect(await finalizeRecordedOutcome(context, item.runDir, item.ledger)).toMatchObject({
          outcome: "no_changes",
          completion: { dropReason: "lost_text" },
        })
        expect((await item.journal.getState()).reflected_completed_steps).toBe(1)
      }
    },
  )

  for (const checkpoint of [false, true]) {
    test(`#given dreams are off ${checkpoint ? "after" : "before"} the check #when the run settles #then it is dropped whole: no hold, nothing reported as left, and what waits starts`, async () => {
      const launched: string[] = []
      let waiting = ""
      const { item, parent, result, paths } = await run(
        {
          seedFiles: { [GUIDE]: guide, [OTHER]: other },
          automatic: true,
          ...(checkpoint ? { checkedBy: "reflection" as const } : {}),
          commit: edits({ [GUIDE]: note("Build first."), [OTHER]: tidied }),
        },
        async (fixture) => {
          waiting = await queueReflection(fixture)
          if (!checkpoint) return
          // The check of a dream that had a note put back, written before dreams were turned off.
          await updateRunLedger(join(fixture.runDir, "ledger.json"), {
            finalizePhase: "validated",
            validatedTipSha: fixture.validation?.tipSha,
            validatedChangedPaths: fixture.validation?.changedPaths,
            droppedCount: 1,
            dropReason: "lost_text",
          })
        },
        {
          launch: (next) => void launched.push(next.runId),
          automaticDream: { disabled: () => true, warnHeld() {}, logDisabled() {} },
        },
      )

      expect(result).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
      expect(result?.completion?.dropReason).toBeUndefined()
      expect(result?.completion?.droppedCount).toBeUndefined()
      // A recovery that settles this run again reads the ledger: the earlier mark must be gone from it too.
      expect(JSON.parse(await readFile(join(item.runDir, "ledger.json"), "utf8"))).not.toHaveProperty("dropReason")
      expect(await notes(paths.repo)).toEqual(parent)
      expect(existsSync(item.worktree.dir)).toBe(false)
      expect(existsSync(join(paths.runtime, "dream", "state.json"))).toBe(false)
      expect(launched).toEqual([waiting])
      expect(await readReflectionHealth(join(paths.reflection, "completions"))).toMatchObject({ streak: 0 })
    })
  }
})

describe("a dream that an earlier version checked without the rule", () => {
  const moved = "Ship on Friday."
  const card = note("ATTRIBUTE: works late.")
  const rejected = `---\ndescription: Card\ndescription: Again\n---\n\nATTRIBUTE: works late.\n${moved}\n`

  let preparedRoot: string
  beforeAll(async () => {
    preparedRoot = await mkdtemp(join(tmpdir(), "recovery-seeds-"))
    const repo = new GitMemoryRepo({ dir: join(preparedRoot, "repo"), agentId: "agent-test" })
    await repo.init({
      seedFiles: Object.entries({
        "system/base.md": "---\ndescription: Base\n---\nbase\n",
        [GUIDE]: guide,
        [CARD]: card,
        [OTHER]: other,
      }).map(([relativePath, content]) => ({ relativePath, content })),
    })
  })
  afterAll(() => rm(preparedRoot, { recursive: true, force: true }))

  for (const checkpoint of [false, true]) {
    describe(checkpoint ? "with the old checkpoint written" : "without the old checkpoint", () => {
      // The old version's check is preparation, done before the test: the test is the recovery.
      let checked: Fixture | undefined
      beforeAll(async () => {
        checked = await finalizationFixture(false, {
          seedFiles: { [GUIDE]: guide, [CARD]: card, [OTHER]: other },
          preparedRepo: join(preparedRoot, "repo"),
          checkedBy: "reflection",
          commit: edits({
            [GUIDE]: note("Build first."),
            [CARD]: rejected,
            ...(checkpoint ? { [OTHER]: tidied } : {}),
          }),
        })
      })
      afterAll(cleanupFinalizationFixtures)

      test(`#given a move to a rejected card #when recovery starts ${checkpoint ? "after" : "before"} the old checkpoint #then the guide keeps the sentence`, async () => {
        const stops: unknown[] = []
        if (checked === undefined) throw new Error("expected the earlier check")
        const { item, result, paths } = await settle(checked, async (fixture) => {
          const old = fixture.validation
          if (old === undefined) throw new Error("expected the earlier check")
          expect(old.dropped?.map((entry) => entry.path)).toEqual([CARD])
          expect(await git(fixture.worktree.dir, "show", `HEAD:${GUIDE}`)).toBe(note("Build first."))
          if (!checkpoint) return
          await updateRunLedger(join(fixture.runDir, "ledger.json"), {
            finalizePhase: "validated",
            validatedTipSha: old.tipSha,
            validatedChangedPaths: old.changedPaths,
            droppedCount: 1,
          })
          const interrupted = {
            identity: fixture.identity,
            reservation: fixture.store,
            now: () => Date.parse("2026-08-11T10:01:00.000Z"),
            async withWriterLock(): Promise<never> {
              throw new Error("Stopped before integration")
            },
          }
          for (let attempt = 0; attempt < 3; attempt += 1) {
            stops.push(
              await finalizeRecordedOutcome(interrupted, fixture.runDir, fixture.ledger).catch(
                (error: unknown) => error,
              ),
            )
          }
        })

        expect(stops).toEqual(
          checkpoint ? Array.from({ length: 3 }, () => new Error("Stopped before integration")) : [],
        )
        expect(await readFile(join(paths.repo, GUIDE), "utf8")).toBe(guide)
        expect(await readFile(join(paths.repo, CARD), "utf8")).toBe(card)
        expect(result?.detail).toContain(GUIDE)
        expect(result?.outcome).toBe(checkpoint ? "merged" : "no_changes")
        expect(result?.completion?.droppedCount).toBe(2)
        expect(await readFile(join(paths.repo, OTHER), "utf8")).toBe(checkpoint ? tidied : other)
        expect(existsSync(item.worktree.dir)).toBe(false)
      })
    })
  }
})

describe("a dream aimed at one note", () => {
  test("#given the target is new #when the dream moves an unrelated system note into it #then the run is refused and the note stays", async () => {
    const base = "---\ndescription: Base\n---\nbase\n"
    const { result, paths } = await run({
      seedFiles: {},
      targetDoc: "reference/new.md",
      commit: edits({ "system/base.md": null, "reference/new.md": base }),
    })

    expect(result).toMatchObject({ outcome: "failed", reason: "invalid_target" })
    expect(await readFile(join(paths.repo, "system/base.md"), "utf8")).toBe(base)
    expect(existsSync(join(paths.repo, "reference/new.md"))).toBe(false)
  })
})
