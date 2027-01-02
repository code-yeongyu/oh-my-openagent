import { afterEach, describe, expect, it } from "bun:test"
import { Buffer } from "node:buffer"
import { spawn } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { mkdtemp, readdir, readFile, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { TranscriptJournal, withLocalJournalLock } from "./store"
import { removeTree } from "../../../../test-support/remove-tree"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

async function createJournal(): Promise<{ dir: string; journal: TranscriptJournal }> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-journal-")))
  tempDirs.push(dir)
  return {
    dir,
    journal: new TranscriptJournal({
      journalDir: dir,
      now: () => new Date("2026-08-09T12:00:00.000Z"),
    }),
  }
}

describe("transcript journal store", () => {
  it("#given three completed assistant messages #when reconciled twice #then rows are idempotent and steps stay derived", async () => {
    // given
    const { dir, journal } = await createJournal()
    const messages = [
      { kind: "user" as const, messageId: "user-1", text: "help" },
      { kind: "assistant" as const, messageId: "assistant-1", textBlocks: ["one"] },
      {
        kind: "assistant" as const,
        messageId: "assistant-tool",
        toolCalls: [{ callId: "tool-1", name: "read" }],
      },
      { kind: "assistant" as const, messageId: "assistant-2", textBlocks: ["two"] },
      { kind: "assistant" as const, messageId: "assistant-3", textBlocks: ["three"] },
    ]

    // when
    const first = await journal.reconcile(messages)
    const second = await journal.reconcile(messages)
    const state = await journal.getState()
    const transcript = await readFile(join(dir, "transcript.jsonl"), "utf8")

    // then
    expect(first).toEqual({ appended: 5, skipped: 0 })
    expect(second).toEqual({ appended: 0, skipped: 5 })
    expect(transcript.trim().split("\n")).toHaveLength(5)
    expect(state).toEqual({
      schema_version: "v3_assistant_steps",
      total_completed_steps: 3,
      reflected_completed_steps: 0,
      steps_since_last_successful_reflection: 3,
      unreflected_bytes: Buffer.byteLength(transcript, "utf8"),
    })
  })

  it("#given a stale derived counter on disk #when state is written #then the counter is recomputed", async () => {
    // given
    const { dir, journal } = await createJournal()
    await journal.reconcile([{ kind: "assistant", messageId: "assistant-1", textBlocks: ["one"] }])
    await writeFile(
      join(dir, "state.json"),
      `${JSON.stringify({
        schema_version: "v3_assistant_steps",
        total_completed_steps: 1,
        reflected_completed_steps: 0,
        steps_since_last_successful_reflection: 99,
      })}\n`,
    )

    // when
    await journal.setPendingCompaction(true)
    const state = await journal.getState()

    // then
    expect(state.steps_since_last_successful_reflection).toBe(1)
    expect(state.pending_compaction).toBe(true)
  })
})

describe("cancellable journal flush", () => {
  it("#given a journal with rows #when flush runs #then it settles and leaves no lock behind", async () => {
    // given
    const { dir, journal } = await createJournal()
    await journal.reconcile([{ kind: "assistant", messageId: "assistant-1", textBlocks: ["one"] }])

    // when
    await journal.flush()

    // then
    expect(existsSync(join(dir, "state.lock"))).toBe(false)
    expect((await readFile(join(dir, "transcript.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1)
  })

  it("#given the state.lock held by a live foreign holder #when flush runs #then it completes without waiting for the lock", async () => {
    // given
    const { dir, journal } = await createJournal()
    await journal.reconcile([{ kind: "assistant", messageId: "assistant-1", textBlocks: ["one"] }])
    const lockPath = join(dir, "state.lock")
    await writeFile(lockPath, `${process.pid}\n`, "utf8")

    // when
    await journal.flush()

    // then
    expect(await readFile(lockPath, "utf8")).toBe(`${process.pid}\n`)
  })

  it("#given a signal aborted before acquisition #when flush runs #then it throws AbortError and creates no lock file", async () => {
    // given
    const { dir, journal } = await createJournal()
    await journal.reconcile([{ kind: "assistant", messageId: "assistant-1", textBlocks: ["one"] }])
    const controller = new AbortController()
    controller.abort()

    // when
    const failure = await journal.flush(controller.signal).catch((error: unknown) => error)

    // then
    expect((failure as Error).name).toBe("AbortError")
    expect(existsSync(join(dir, "state.lock"))).toBe(false)
  })

  it("#given an abort during the acquisition retry loop #when the lock is contended #then it throws without acquiring", async () => {
    // given
    const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-journal-lock-")))
    tempDirs.push(dir)
    const lockPath = join(dir, "state.lock")
    await writeFile(lockPath, "held-by-another-holder\n", "utf8")
    const controller = new AbortController()
    let taskRuns = 0

    // when
    queueMicrotask(() => controller.abort())
    const failure = await withLocalJournalLock(
      lockPath,
      async () => {
        taskRuns += 1
      },
      controller.signal,
    ).catch((error: unknown) => error)

    // then
    expect((failure as Error).name).toBe("AbortError")
    expect(taskRuns).toBe(0)
    expect(await readFile(lockPath, "utf8")).toBe("held-by-another-holder\n")
  })

  it("#given an abort raised while the task holds the lock #when the task settles #then the lock file is released anyway", async () => {
    // given
    const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-journal-lock-")))
    tempDirs.push(dir)
    const lockPath = join(dir, "state.lock")
    const controller = new AbortController()

    // when
    await withLocalJournalLock(
      lockPath,
      async () => {
        controller.abort()
        expect(existsSync(lockPath)).toBe(true)
      },
      controller.signal,
    )

    // then
    expect(existsSync(lockPath)).toBe(false)
  })

  describe("stale journal lock recovery", () => {
    async function spawnExitedChildPid(): Promise<number> {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" })
      await new Promise<void>((resolve, reject) => {
        child.once("exit", () => resolve())
        child.once("error", reject)
      })
      if (child.pid === undefined) throw new Error("exited child has no pid")
      return child.pid
    }

    it("#given a lock file left by a dead process #when the lock is acquired #then the stale lock is reclaimed and the task runs", async () => {
      // given
      const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-journal-lock-")))
      tempDirs.push(dir)
      const lockPath = join(dir, "state.lock")
      const deadPid = await spawnExitedChildPid()
      await writeFile(lockPath, `${deadPid}\n`, "utf8")

      // when
      let taskRuns = 0
      await withLocalJournalLock(lockPath, async () => {
        taskRuns += 1
        const payload = await readFile(lockPath, "utf8")
        expect(payload.startsWith(`${process.pid}\n`)).toBe(true)
      })

      // then
      expect(taskRuns).toBe(1)
      expect(existsSync(lockPath)).toBe(false)
    })

    it("#given a payload-free lock file abandoned mid-acquisition #when the lock is acquired #then the artifact is reclaimed by age", async () => {
      // given
      const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-journal-lock-")))
      tempDirs.push(dir)
      const lockPath = join(dir, "state.lock")
      await writeFile(lockPath, "", "utf8")
      const abandonedAt = new Date(Date.now() - 60_000)
      await utimes(lockPath, abandonedAt, abandonedAt)

      // when
      let taskRuns = 0
      await withLocalJournalLock(lockPath, async () => {
        taskRuns += 1
      })

      // then
      expect(taskRuns).toBe(1)
      expect(existsSync(lockPath)).toBe(false)
    })

    // Waits the full 5 s acquisition deadline before it can throw, and bun gives every file after the
    // first in a plain `bun test` run only its 5 s default, so this test carries its own budget.
    it("#given a lock file owned by a live process #when the wait deadline passes #then it throws and the live lock is never stolen", async () => {
      // given
      const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-journal-lock-")))
      tempDirs.push(dir)
      const lockPath = join(dir, "state.lock")
      await writeFile(lockPath, `${process.pid}\n`, "utf8")

      // when
      let taskRuns = 0
      const failure = await withLocalJournalLock(lockPath, async () => {
        taskRuns += 1
      }).catch((error: unknown) => error)

      // then
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).name).toBe("JournalLockTimeoutError")
      expect(taskRuns).toBe(0)
      expect(await readFile(lockPath, "utf8")).toBe(`${process.pid}\n`)
    }, 15_000)
  })

  it("#given an injected journal lock #when flush runs #then the lock is never invoked", async () => {
    // given
    const { dir, journal } = await createJournal()
    await journal.reconcile([{ kind: "assistant", messageId: "assistant-1", textBlocks: ["one"] }])
    const lockFree = new TranscriptJournal({
      journalDir: dir,
      lock: async () => {
        throw new Error("flush must not take the journal lock")
      },
    })

    // when
    await lockFree.flush()

    // then
    expect(existsSync(join(dir, "state.lock"))).toBe(false)
  })
})

describe("transcript journal state writes", () => {
  it("#given the platform refuses the state rename #when state is written #then the write rejects and leaves no temporary file", async () => {
    // given
    const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-journal-refused-")))
    tempDirs.push(dir)
    const journal = new TranscriptJournal({
      journalDir: dir,
      now: () => new Date("2026-08-09T12:00:00.000Z"),
      renameFile: async () => {
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })
      },
    })

    // when
    const written = journal.setPendingCompaction(true)

    // then
    await expect(written).rejects.toMatchObject({ code: "EPERM" })
    expect((await readdir(dir)).filter((name) => name.startsWith("state.json.tmp-"))).toEqual([])
  })
})

describe("transcript journal with nothing to record (#9737)", () => {
  async function missingJournal(): Promise<{ dir: string; journal: TranscriptJournal }> {
    const parent = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-journal-missing-")))
    tempDirs.push(parent)
    const dir = join(parent, "session-without-messages")
    return { dir, journal: new TranscriptJournal({ journalDir: dir, now: () => new Date("2026-08-09T12:00:00.000Z") }) }
  }

  it("#given no journal yet #when reconciled or appended with nothing #then nothing is written", async () => {
    // given
    const { dir, journal } = await missingJournal()

    // when
    const reconciled = await journal.reconcile([])
    const appended = await journal.append([])

    // then
    expect(reconciled).toEqual({ appended: 0, skipped: 0 })
    expect(appended).toEqual({ appended: 0, skipped: 0 })
    expect(existsSync(dir)).toBe(false)
  })

  it("#given no journal yet #when its state, entries or a reflection snapshot are read #then they are empty and nothing is written", async () => {
    // given
    const { dir, journal } = await missingJournal()

    // when
    const state = await journal.getState()
    const entries = await journal.readEntries()
    const snapshot = await journal.captureReflectionSnapshot()

    // then
    expect(state.total_completed_steps).toBe(0)
    expect(entries).toEqual([])
    expect(snapshot).toBeNull()
    expect(existsSync(dir)).toBe(false)
  })

  it("#given no journal yet #when the first real message is reconciled #then the journal is created with it", async () => {
    // given
    const { dir, journal } = await missingJournal()

    // when
    const result = await journal.reconcile([{ kind: "user", messageId: "user-1", text: "hello" }])

    // then
    expect(result).toEqual({ appended: 1, skipped: 0 })
    expect((await readFile(join(dir, "transcript.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1)
    expect(existsSync(join(dir, "state.json"))).toBe(true)
  })
})

describe("torn last line scenarios", () => {
  async function createTestJournal(): Promise<{ dir: string; journal: TranscriptJournal }> {
    const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-journal-torn-")));
    tempDirs.push(dir);
    return {
      dir,
      journal: new TranscriptJournal({
        journalDir: dir,
        now: () => new Date("2026-08-09T12:00:00.000Z"),
      }),
    };
  }

  it("#given a torn last line (last 9 bytes removed) #when readEntriesSnapshot #then the torn line is truncated and only complete entries are read", async () => {
    // given
    const { dir, journal } = await createTestJournal();
    const entry1 = '{"source_line_id":"entry1","source_message_id":"msg1","type":"assistant","content":"Hello"}';
    const fullEntry2 = '{"source_line_id":"entry2","source_message_id":"msg2","type":"assistant","content":"World"}';
    const tornEntry2 = fullEntry2.slice(0, -9); // Remove last 9 bytes
    await writeFile(join(dir, "transcript.jsonl"), entry1 + "\n" + tornEntry2, "utf8");

    // when
    const entries = await journal.readEntriesSnapshot();

    // then
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toBe("Hello");
  });

  it("#given a missing final line break #when append then re-read #then new entry is on its own line", async () => {
    // given
    const { dir, journal } = await createTestJournal();
    const entry1 = '{"source_line_id":"entry1","source_message_id":"msg1","type":"assistant","content":"Hello"}';
    await writeFile(join(dir, "transcript.jsonl"), entry1, "utf8"); // No trailing newline

    // when
    await journal.append([
      { source_line_id: "entry2", source_message_id: "msg2", type: "assistant", content: "World" }
    ]);

    // then
    const entries = await journal.readEntriesSnapshot();
    expect(entries).toHaveLength(2);
    expect(entries[1].content).toBe("World");
  });

  it("#given a missing final line break #when reconcile then read #then entries are parsed correctly", async () => {
    // given
    const { dir, journal } = await createTestJournal();
    const entry1 = '{"source_line_id":"entry1","source_message_id":"msg1","type":"assistant","content":"Hello"}';
    const entry2 = '{"source_line_id":"entry2","source_message_id":"msg2","type":"assistant","content":"World"}';
    await writeFile(join(dir, "transcript.jsonl"), entry1 + "\n" + entry2, "utf8"); // No trailing newline

    // when
    await journal.reconcile([{ kind: "assistant", messageId: "msg3", textBlocks: ["New"] }]);
    const entries = await journal.readEntriesSnapshot();

    // then
    expect(entries).toHaveLength(2);
    expect(entries[0].content).toBe("Hello");
    expect(entries[1].content).toBe("World");
  });
});
