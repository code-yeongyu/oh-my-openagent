import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmSyncEfaultTolerant } from "./teardown.test-support"

import {
  AGREEMENTS_PATH,
  AGREEMENTS_LOG_PATH,
  draw,
  line,
  GitMemoryRepo,
  acquireLock,
  buildIdentityPaths,
  createLockRecord,
  memoryWriterLockPath,
  releaseLock,
  renderMemoryFile,
} from "@oh-my-opencode/memory-core"
import { writeFile } from "@oh-my-opencode/memory-core/fs"

import { createMemoryIdentityContext } from "./context"
import { guardedStatus, readUi } from "./wiring-context"
import {
  MEMORY_STATUS_KEY,
  SYNC_BLOCKED_SEGMENT,
  SYNC_HELD_SEGMENT,
  estimateSystemTokens,
  estimateSystemTokensCached,
  refreshMemoryStatus,
  type GitRepoForStatus,
  type MemoryStatusUi,
} from "./status"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSyncEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

interface RecordingUi {
  readonly statusCalls: Array<{ key: string; text: string | undefined }>
  readonly notifications: Array<{ message: string; level: string }>
  readonly ui: MemoryStatusUi
}

function recordingUi(): RecordingUi {
  const statusCalls: Array<{ key: string; text: string | undefined }> = []
  const notifications: Array<{ message: string; level: string }> = []
  return {
    statusCalls,
    notifications,
    ui: {
      setStatus: (key, text) => statusCalls.push({ key, text }),
      notify: (message, level) => notifications.push({ message, level }),
    },
  }
}

interface FixtureRepo {
  readonly repoPath: string
  readonly repo: GitMemoryRepo
}

async function createFixtureRepo(
  seedFiles: ReadonlyArray<{ relativePath: string; content: string }>,
): Promise<FixtureRepo> {
  const root = mkdtempSync(join(tmpdir(), "omo-memory-status-"))
  roots.push(root)
  const paths = buildIdentityPaths(root, "agent-test-id")
  const repo = new GitMemoryRepo({ dir: paths.repo, agentId: "agent-test" })
  await repo.init({
    authorName: "Test Agent",
    seedFiles: [...seedFiles],
  })
  return { repoPath: paths.repo, repo }
}

function contextFor(repoPath: string, identity = "agent-test-id") {
  const paths = buildIdentityPaths(join(repoPath, "..", "..", ".."), identity)
  return createMemoryIdentityContext({
    identity,
    identityPaths: { ...paths, repo: repoPath },
    binding: { identity, repoPathHash: "hash", boundAt: 1 },
  })
}

function committedFiles(files: Readonly<Record<string, string>>): Pick<GitRepoForStatus, "lsTreeBlobs" | "readBlobs"> {
  return {
    lsTreeBlobs: async () => Object.keys(files).map((path) => ({ path, oid: `oid:${path}` })),
    readBlobs: async (oids) => new Map(oids.map((oid) => [oid, files[oid.slice("oid:".length)] ?? ""])),
  }
}

function segmentRepo(overrides: Partial<GitRepoForStatus> = {}): GitRepoForStatus {
  return {
    head: async () => "abcdef1234567890",
    headCommitTimestamp: async () => Date.parse("2026-08-10T00:00:00.000Z") / 1000,
    ...committedFiles({}),
    status: async () => "",
    ...overrides,
  }
}

function segmentContext(input: {
  readonly identity?: string
  readonly sessionId?: string
  readonly backlogSteps?: number
  readonly failures?: number
  readonly parked?: boolean
}) {
  const identity = input.identity ?? "fake-agent"
  const root = mkdtempSync(join(tmpdir(), "omo-memory-segments-"))
  roots.push(root)
  const paths = buildIdentityPaths(root, identity)
  if (input.parked === true) {
    mkdirSync(paths.reflection, { recursive: true })
    writeFileSync(
      join(paths.reflection, "park.json"),
      JSON.stringify({
        version: 1,
        streak: 3,
        parkedAt: new Date(SEGMENT_NOW - 60_000).toISOString(),
        lastFailure: {
          runId: "run-2",
          at: new Date(SEGMENT_NOW - 60_000).toISOString(),
          fingerprint: "spawn_failed:Model not found",
          retryable: false,
          reason: "spawn_failed",
        },
      }),
    )
  }
  if (input.sessionId !== undefined && input.backlogSteps !== undefined) {
    const stateDir = join(paths.transcripts, input.sessionId)
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(
      join(stateDir, "state.json"),
      JSON.stringify({
        schema_version: "v3_assistant_steps",
        total_completed_steps: input.backlogSteps,
        reflected_completed_steps: 0,
        steps_since_last_successful_reflection: input.backlogSteps,
      }),
    )
  }
  for (let index = 0; index < (input.failures ?? 0); index += 1) {
    const completionsDir = join(paths.reflection, "completions")
    mkdirSync(completionsDir, { recursive: true })
    writeFileSync(
      join(completionsDir, `run-${index}.json`),
      JSON.stringify({
        schemaVersion: 1,
        runId: `run-${index}`,
        outcome: "failed",
        reason: "spawn_failed",
        detail: "boom",
        finishedAt: new Date(Date.now() - ((input.failures ?? 0) - index) * 60_000).toISOString(),
        delivery: { status: "consumed" },
      }),
    )
  }
  return createMemoryIdentityContext({
    identity,
    identityPaths: paths,
    binding: { identity, repoPathHash: "hash", boundAt: 1 },
  })
}

const SEGMENT_NOW = Date.parse("2026-08-10T00:01:30.000Z")

describe("refreshMemoryStatus segments", () => {
  test("#given a dirty memory worktree #when refresh runs #then the footer carries the dirty marker", async () => {
    const context = segmentContext({})
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo({ status: async () => " M system/persona.md\n" }),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago*" }])
  }, 30_000)

  test("#given a writer between its file write and its commit under the memory-write lock #when refresh samples the tree #then it waits for the commit and shows no dirty marker", async () => {
    // #13046: the dirty marker is a sample of the working tree, and a writer leaves the tree dirty from its file
    // write until its commit, all under the memory-write lock. The writer here commits and releases only after real
    // file I/O, so a sampler that does not take the lock reads the tree mid-write; one that does sees the commit.
    const context = segmentContext({})
    mkdirSync(context.identityPaths.locks, { recursive: true })
    const lockPath = memoryWriterLockPath(context.identityPaths.locks)
    const writer = await createLockRecord("test memory writer")
    await acquireLock(lockPath, writer)
    let uncommitted = true
    let committed: Promise<void> | undefined
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      checkAdvisory: false,
      now: () => SEGMENT_NOW,
      gitRepo: segmentRepo({
        headCommitTimestamp: async () => {
          committed ??= (async () => {
            await writeFile(join(context.identityPaths.locks, "writer-commit-marker"), "committed")
            uncommitted = false
            await releaseLock(lockPath, writer)
          })()
          return Date.parse("2026-08-10T00:00:00.000Z") / 1000
        },
        status: async () => (uncommitted ? " M system/persona.md\n" : ""),
      }),
    })
    await committed

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago" }])
  })

  test("#given an older refresh whose read lands after a newer refresh published #when both finish #then the older line never replaces the newer one", async () => {
    // #13046: footer refreshes read memory state at different moments and finish in any order. The older refresh
    // here starts first, reads the tree while a write is still uncommitted, and finishes only after a newer refresh
    // has read the committed tree and published; publishing its result would put a stale line back on screen.
    const context = segmentContext({})
    const recorder = recordingUi()
    const shared = {
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      checkAdvisory: false,
      now: () => SEGMENT_NOW,
    }
    let finishOlderRead: (porcelain: string) => void = () => {}
    const olderRead = new Promise<string>((resolve) => {
      finishOlderRead = resolve
    })
    let markOlderReading: () => void = () => {}
    const olderReading = new Promise<void>((resolve) => {
      markOlderReading = resolve
    })

    const older = refreshMemoryStatus({
      ...shared,
      gitRepo: segmentRepo({
        status: () => {
          markOlderReading()
          return olderRead
        },
      }),
    })
    await olderReading
    await refreshMemoryStatus({ ...shared, gitRepo: segmentRepo({ status: async () => "" }) })
    finishOlderRead(" M system/persona.md\n")
    await older

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago" }])
  })

  test("#given the settle publisher's guarded handle and a newer refresh through the host #when the settle read lands last #then the settle line never replaces the newer one", async () => {
    // #14825 review M1: the agent_settled footer refresh publishes through a guarded wrapper of the host handle. That
    // wrapper must share the host's refresh sequence, or its older read overwrites a line a newer refresh published.
    const context = segmentContext({})
    const recorder = recordingUi()
    const eventCtx = { ui: recorder.ui }
    const host = readUi(eventCtx)
    if (host === undefined) throw new Error("readUi returned no handle")
    const settleHandle = guardedStatus(host, () => true)
    const shared = {
      context,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      checkAdvisory: false,
      now: () => SEGMENT_NOW,
    }
    let finishSettleRead: (porcelain: string) => void = () => {}
    const settleRead = new Promise<string>((resolve) => {
      finishSettleRead = resolve
    })
    let markSettleReading: () => void = () => {}
    const settleReading = new Promise<void>((resolve) => {
      markSettleReading = resolve
    })

    const settle = refreshMemoryStatus({
      ...shared,
      ui: { ...settleHandle, notify: () => {} },
      gitRepo: segmentRepo({
        status: () => {
          markSettleReading()
          return settleRead
        },
      }),
    })
    await settleReading
    await refreshMemoryStatus({ ...shared, ui: host, gitRepo: segmentRepo({ status: async () => "" }) })
    finishSettleRead(" M system/persona.md\n")
    await settle

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago" }])
  })

  test("#given a refresh in flight when the footer is cleared #when its read lands after the clear #then the cleared footer stays clear", async () => {
    // #14825 review L1: a clear (session start or shutdown) supersedes every refresh already requested, the newest too.
    const context = segmentContext({})
    const recorder = recordingUi()
    const host = readUi({ ui: recorder.ui })
    if (host === undefined) throw new Error("readUi returned no handle")
    let finishRead: (porcelain: string) => void = () => {}
    const read = new Promise<string>((resolve) => {
      finishRead = resolve
    })
    let markReading: () => void = () => {}
    const reading = new Promise<void>((resolve) => {
      markReading = resolve
    })

    const inFlight = refreshMemoryStatus({
      context,
      ui: host,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      checkAdvisory: false,
      now: () => SEGMENT_NOW,
      gitRepo: segmentRepo({
        status: () => {
          markReading()
          return read
        },
      }),
    })
    await reading
    host.setStatus(MEMORY_STATUS_KEY, undefined)
    finishRead("")
    await inFlight

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: undefined }])
  })

  test("#given a tree left dirty with no writer holding the lock #when refresh runs #then the dirty marker still renders", async () => {
    const context = segmentContext({})
    mkdirSync(context.identityPaths.locks, { recursive: true })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      checkAdvisory: false,
      now: () => SEGMENT_NOW,
      gitRepo: segmentRepo({ status: async () => " M system/persona.md\n" }),
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago*" }])
  })

  test("#given a clean worktree with a backlog of fourteen steps #when refresh runs #then the backlog segment renders", async () => {
    const context = segmentContext({ sessionId: "session-a", backlogSteps: 14 })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo(),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
      sessionId: "session-a",
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago (+14)" }])
  }, 30_000)

  test("#given a zero backlog #when refresh runs #then no backlog segment renders", async () => {
    const context = segmentContext({ sessionId: "session-a", backlogSteps: 0 })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo(),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
      sessionId: "session-a",
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago" }])
  }, 30_000)

  test("#given three consecutive reflection failures #when refresh runs #then the streak badge renders", async () => {
    const context = segmentContext({ failures: 3 })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo(),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago !3" }])
  }, 30_000)

  test("#given automatic reflection is parked #when refresh runs #then the footer says paused after the streak badge", async () => {
    const context = segmentContext({ failures: 3, parked: true })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo(),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago !3 paused" }])
  }, 30_000)

  test("#given only two consecutive failures #when refresh runs #then no streak badge renders", async () => {
    const context = segmentContext({ failures: 2 })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo(),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago" }])
  }, 30_000)

  test("#given dirty, backlog, and streak all present #when refresh runs #then segments render in fixed order", async () => {
    const context = segmentContext({
      identity: "agent",
      sessionId: "session-a",
      backlogSteps: 7,
      failures: 3,
    })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo({ status: async () => "?? scratch.md\n" }),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
      sessionId: "session-a",
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:agent 1m ago* (+7) !3" }])
  }, 30_000)

  test("#given an assembled line over sixty characters #when refresh runs #then segments drop right to left until it fits", async () => {
    const identity = "a".repeat(45)
    const context = segmentContext({ identity, sessionId: "session-a", backlogSteps: 7, failures: 3 })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo({ status: async () => "?? scratch.md\n" }),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
      sessionId: "session-a",
    })

    // base `mem:<45 chars> 1m ago` is 56; `*` fits at 57, `* (+7)` would be 62.
    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: `mem:${identity} 1m ago*` }])
    expect(recorder.statusCalls[0]?.text?.length).toBeLessThanOrEqual(60)
  }, 30_000)

  test("#given a base line already past the width budget #when refresh runs #then every segment drops", async () => {
    const identity = "b".repeat(54)
    const context = segmentContext({ identity, sessionId: "session-a", backlogSteps: 7, failures: 3 })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo({ status: async () => "?? scratch.md\n" }),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
      sessionId: "session-a",
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: `mem:${identity} 1m ago` }])
  }, 30_000)

  test("#given memory sync failing #when refresh runs #then the footer says sync blocked, kept even when other segments drop (omo #10637)", async () => {
    const identity = "a".repeat(32)
    const context = segmentContext({ identity, sessionId: "session-a", backlogSteps: 7, failures: 3 })
    const recorder = recordingUi()
    const repos: string[] = []
    const failing = {
      kind: "failing",
      since: 0,
      attempts: 1,
      failure: { kind: "offline", reason: "r", action: "a" },
    } as const

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo({ status: async () => "?? scratch.md\n" }),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
      sessionId: "session-a",
      syncStatus: async (repo) => {
        repos.push(repo)
        return failing
      },
    })

    expect(repos).toEqual([context.identityPaths.repo])
    expect(recorder.statusCalls).toEqual([
      { key: MEMORY_STATUS_KEY, text: `mem:${identity} 1m ago*${SYNC_BLOCKED_SEGMENT}` },
    ])
    expect(recorder.statusCalls[0]?.text?.length).toBeLessThanOrEqual(60)
  }, 30_000)

  const heldFailure = {
    kind: "oversized_item",
    keys: ["big.md"],
    stuck: [],
    limitBytes: 8388608,
    reason: "r",
    action: "a",
  } as const
  test.each([
    ["holding files", { kind: "held", at: 1, held: { since: 0, attempts: 1, failure: heldFailure } } as const],
    [
      "paused at a refused entry while holding files",
      { kind: "paused", seq: 1, code: "signature", held: { since: 0, attempts: 1, failure: heldFailure } } as const,
    ],
  ])(
    "#given memory sync %s #when refresh runs #then the footer says sync held, never sync blocked (#12284)",
    async (_name, status) => {
      const identity = "a".repeat(32)
      const context = segmentContext({ identity, sessionId: "session-a" })
      const recorder = recordingUi()
      await refreshMemoryStatus({
        context,
        ui: recorder.ui,
        compileWarnTokens: 30_000,
        alreadyNotified: false,
        gitRepo: segmentRepo({}),
        now: () => SEGMENT_NOW,
        checkAdvisory: false,
        sessionId: "session-a",
        syncStatus: async () => status,
      })
      expect(recorder.statusCalls).toEqual([
        { key: MEMORY_STATUS_KEY, text: `mem:${identity} 1m ago${SYNC_HELD_SEGMENT}` },
      ])
    },
    30_000,
  )

  test("#given memory sync synced, idle, or a reader that throws #when refresh runs #then no sync segment renders (omo #10637)", async () => {
    const context = segmentContext({})
    for (const syncStatus of [
      async () => ({ kind: "synced", at: 1, updatedWhileOffline: 0 }) as const,
      async () => null,
      async () => {
        throw new Error("runner gone")
      },
    ]) {
      const recorder = recordingUi()
      await refreshMemoryStatus({
        context,
        ui: recorder.ui,
        compileWarnTokens: 30_000,
        alreadyNotified: false,
        gitRepo: segmentRepo(),
        now: () => SEGMENT_NOW,
        checkAdvisory: false,
        syncStatus,
      })
      expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago" }])
    }
  }, 30_000)

  test("#given a repo with no HEAD #when refresh runs #then no git status work happens", async () => {
    const context = segmentContext({ sessionId: "session-a", backlogSteps: 9 })
    const recorder = recordingUi()
    let statusCalls = 0

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo({
        head: async () => null,
        status: async () => {
          statusCalls += 1
          return " M x"
        },
      }),
      now: () => SEGMENT_NOW,
      sessionId: "session-a",
    })

    expect(statusCalls).toBe(0)
    expect(recorder.statusCalls).toEqual([])
  }, 30_000)

  test("#given footer rendering disabled #when refresh runs #then no git status call happens", async () => {
    const context = segmentContext({ sessionId: "session-a", backlogSteps: 9 })
    const recorder = recordingUi()
    let statusCalls = 0

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo({
        status: async () => {
          statusCalls += 1
          return " M x"
        },
      }),
      now: () => SEGMENT_NOW,
      showFooter: false,
      checkAdvisory: false,
      sessionId: "session-a",
    })

    expect(statusCalls).toBe(0)
    expect(recorder.statusCalls).toEqual([])
  }, 30_000)

  test("#given a future commit timestamp with dirty state #when refresh runs #then the future-age guard still suppresses the footer", async () => {
    const context = segmentContext({})
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo({
        headCommitTimestamp: async () => Date.parse("2026-08-10T00:02:00.000Z") / 1000,
        status: async () => " M x",
      }),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
    })

    expect(recorder.statusCalls).toEqual([])
  }, 30_000)

  test("#given git status throws #when refresh runs #then the base footer still renders", async () => {
    const context = segmentContext({})
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: segmentRepo({
        status: async () => {
          throw new Error("git exploded")
        },
      }),
      now: () => SEGMENT_NOW,
      checkAdvisory: false,
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago" }])
  }, 30_000)
})

describe("refreshMemoryStatus", () => {
  test("#given a committed HEAD ninety seconds old #when refresh runs #then footer shows system-clock-relative age", async () => {
    const fakeRepo: GitRepoForStatus = {
      head: async () => "abcdef1234567890",
      headCommitTimestamp: async () => Date.parse("2026-08-10T00:00:00.000Z") / 1000,
      ...committedFiles({}),
      status: async () => "",
    }
    const context = createMemoryIdentityContext({
      identity: "fake-agent",
      identityPaths: buildIdentityPaths("/tmp/nonexistent", "fake-agent"),
      binding: { identity: "fake-agent", repoPathHash: "hash", boundAt: 1 },
    })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30000,
      alreadyNotified: false,
      gitRepo: fakeRepo,
      now: () => Date.parse("2026-08-10T00:01:30.000Z"),
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago" }])
  }, 30_000)

  test("#given committed HEAD ages across display buckets #when refresh runs #then compact labels follow the system clock", async () => {
    const now = Date.parse("2026-08-10T12:00:00.000Z")
    for (const [ageMs, expected] of [
      [30_000, "just now"],
      [2 * 60 * 60_000, "2h ago"],
      [3 * 24 * 60 * 60_000, "3d ago"],
    ] as const) {
      const fakeRepo: GitRepoForStatus = {
        head: async () => "abcdef1234567890",
        headCommitTimestamp: async () => (now - ageMs) / 1000,
        ...committedFiles({}),
        status: async () => "",
      }
      const context = createMemoryIdentityContext({
        identity: "fake-agent",
        identityPaths: buildIdentityPaths("/tmp/nonexistent", "fake-agent"),
        binding: { identity: "fake-agent", repoPathHash: "hash", boundAt: 1 },
      })
      const recorder = recordingUi()

      await refreshMemoryStatus({
        context,
        ui: recorder.ui,
        compileWarnTokens: 30_000,
        alreadyNotified: false,
        gitRepo: fakeRepo,
        now: () => now,
      })

      expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: `mem:fake-agent ${expected}` }])
    }
  }, 30_000)

  test("#given system memory exactly at the soft pressure threshold #when refresh runs #then one pressure dream request fires without changing the advisory notify", async () => {
    const pressureRequests: number[] = []
    const fakeRepo: GitRepoForStatus = {
      head: async () => "abcdef1234567890",
      headCommitTimestamp: async () => null,
      ...committedFiles({ "system/persona.md": renderMemoryFile({ description: "Persona" }, "P".repeat(250)) }),
      status: async () => "",
    }
    const context = createMemoryIdentityContext({
      identity: "pressure-agent",
      identityPaths: buildIdentityPaths("/tmp/nonexistent", "pressure-agent"),
      binding: { identity: "pressure-agent", repoPathHash: "hash", boundAt: 1 },
    })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 100,
      alreadyNotified: false,
      gitRepo: fakeRepo,
      requestPressureDream: async () => {
        pressureRequests.push(1)
      },
    })

    expect(pressureRequests).toHaveLength(1)
    expect(recorder.notifications).toEqual([])
  })

  test("#given system memory below the soft pressure threshold #when refresh runs #then no pressure dream request fires", async () => {
    const pressureRequests: number[] = []
    const fakeRepo: GitRepoForStatus = {
      head: async () => "abcdef1234567890",
      headCommitTimestamp: async () => null,
      ...committedFiles({ "system/persona.md": renderMemoryFile({ description: "Persona" }, "P".repeat(246)) }),
      status: async () => "",
    }
    const context = createMemoryIdentityContext({
      identity: "pressure-agent",
      identityPaths: buildIdentityPaths("/tmp/nonexistent", "pressure-agent"),
      binding: { identity: "pressure-agent", repoPathHash: "hash", boundAt: 1 },
    })

    await refreshMemoryStatus({
      context,
      ui: recordingUi().ui,
      compileWarnTokens: 100,
      alreadyNotified: false,
      gitRepo: fakeRepo,
      requestPressureDream: async () => {
        pressureRequests.push(1)
      },
    })

    expect(pressureRequests).toEqual([])
  })

  test("#given a ledger whose hidden receipts alone exceed the advisory #when refresh runs #then no dream is requested and no advisory notify fires", async () => {
    const pressureRequests: number[] = []
    const receipts = `<!-- agreement-event: ${"a".repeat(64)} -->\n`.repeat(1500)
    const agreement =
      "- [project] Keep tests. <!-- id: 0123456789; by: human; n: 1; since: 2026-10-01; status: active -->"
    const fakeRepo: GitRepoForStatus = {
      head: async () => "abcdef1234567890",
      headCommitTimestamp: async () => null,
      ...committedFiles({
        [AGREEMENTS_PATH]: renderMemoryFile({ description: "Ledger" }, `${agreement}\n${receipts}`),
      }),
      status: async () => "",
    }
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context: createMemoryIdentityContext({
        identity: "pressure-agent",
        identityPaths: buildIdentityPaths("/tmp/nonexistent", "pressure-agent"),
        binding: { identity: "pressure-agent", repoPathHash: "hash", boundAt: 1 },
      }),
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: fakeRepo,
      requestPressureDream: () => {
        pressureRequests.push(1)
      },
    })

    expect(pressureRequests).toEqual([])
    expect(recorder.notifications).toEqual([])
  })

  test("#given pressure advisory work is already deduped #when refresh runs over threshold #then neither estimate-driven path fires again", async () => {
    const calls = { tree: 0, pressure: 0 }
    const fakeRepo: GitRepoForStatus = {
      head: async () => "abcdef1234567890",
      headCommitTimestamp: async () => null,
      ...committedFiles({ "system/persona.md": renderMemoryFile({ description: "Persona" }, "P".repeat(400)) }),
      lsTreeBlobs: async () => {
        calls.tree += 1
        return []
      },
      status: async () => "",
    }
    const context = createMemoryIdentityContext({
      identity: "pressure-agent",
      identityPaths: buildIdentityPaths("/tmp/nonexistent", "pressure-agent"),
      binding: { identity: "pressure-agent", repoPathHash: "hash", boundAt: 1 },
    })

    await refreshMemoryStatus({
      context,
      ui: recordingUi().ui,
      compileWarnTokens: 100,
      alreadyNotified: true,
      gitRepo: fakeRepo,
      requestPressureDream: async () => {
        calls.pressure += 1
      },
    })

    expect(calls).toEqual({ tree: 0, pressure: 0 })
  })

  test("#given system markdown under the advisory threshold #when refresh runs #then no advisory notify fires", async () => {
    const smallContent = renderMemoryFile({ description: "Small" }, "x".repeat(100))
    const { repoPath } = await createFixtureRepo([
      { relativePath: "system/persona.md", content: smallContent },
      { relativePath: "system/notes.md", content: smallContent },
    ])
    const context = contextFor(repoPath)
    const recorder = recordingUi()

    const result = await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30000,
      alreadyNotified: false,
    })

    expect(recorder.notifications).toEqual([])
    expect(result.notified).toBe(false)
  }, 30_000)

  test("#given system markdown at or above the advisory threshold #when refresh runs #then one warning notify fires with token estimate", async () => {
    const bigContent = renderMemoryFile({ description: "Large" }, "A".repeat(120_000))
    const { repoPath } = await createFixtureRepo([
      { relativePath: "system/persona.md", content: bigContent },
      { relativePath: "system/extra.md", content: bigContent },
    ])
    const context = contextFor(repoPath)
    const recorder = recordingUi()

    const result = await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
    })

    expect(recorder.notifications).toHaveLength(1)
    expect(recorder.notifications[0]?.level).toBe("warning")
    expect(recorder.notifications[0]?.message).toContain("system memory")
    expect(recorder.notifications[0]?.message).toContain("tokens")
    expect(recorder.notifications[0]?.message).toContain("/doctor")
    expect(result.notified).toBe(true)
  }, 30_000)

  test("#given footer rendering disabled at session bind #when memory is oversized #then advisory fires without a footer", async () => {
    const fakeRepo: GitRepoForStatus = {
      head: async () => "abcdef1234567890",
      headCommitTimestamp: async () => Date.parse("2026-08-10T00:00:00.000Z") / 1000,
      ...committedFiles({ "system/persona.md": renderMemoryFile({ description: "Persona" }, "oversized memory body") }),
      status: async () => "",
    }
    const context = createMemoryIdentityContext({
      identity: "fake-agent",
      identityPaths: buildIdentityPaths("/tmp/nonexistent", "fake-agent"),
      binding: { identity: "fake-agent", repoPathHash: "hash", boundAt: 1 },
    })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 1,
      alreadyNotified: false,
      gitRepo: fakeRepo,
      now: () => Date.parse("2026-08-10T00:01:30.000Z"),
      showFooter: false,
    })

    expect(recorder.statusCalls).toEqual([])
    expect(recorder.notifications).toHaveLength(1)
  }, 30_000)

  test("#given advisory checking disabled after first memory use #when memory is oversized #then footer renders without another warning", async () => {
    const fakeRepo: GitRepoForStatus = {
      head: async () => "abcdef1234567890",
      headCommitTimestamp: async () => Date.parse("2026-08-10T00:00:00.000Z") / 1000,
      ...committedFiles({ "system/persona.md": renderMemoryFile({ description: "Persona" }, "oversized memory body") }),
      status: async () => "",
    }
    const context = createMemoryIdentityContext({
      identity: "fake-agent",
      identityPaths: buildIdentityPaths("/tmp/nonexistent", "fake-agent"),
      binding: { identity: "fake-agent", repoPathHash: "hash", boundAt: 1 },
    })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 1,
      alreadyNotified: false,
      gitRepo: fakeRepo,
      now: () => Date.parse("2026-08-10T00:01:30.000Z"),
      checkAdvisory: false,
    })

    expect(recorder.statusCalls).toEqual([{ key: MEMORY_STATUS_KEY, text: "mem:fake-agent 1m ago" }])
    expect(recorder.notifications).toEqual([])
  }, 30_000)

  test("#given an already-notified session #when refresh runs again over threshold #then no second notify fires", async () => {
    const bigContent = renderMemoryFile({ description: "Large" }, "B".repeat(120_000))
    const { repoPath } = await createFixtureRepo([{ relativePath: "system/persona.md", content: bigContent }])
    const context = contextFor(repoPath)
    const recorder = recordingUi()

    const result = await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: true,
    })

    expect(recorder.notifications).toEqual([])
    expect(result.notified).toBe(false)
  }, 30_000)

  test("#given a repo with no HEAD #when refresh runs #then no footer or advisory appears", async () => {
    const root = mkdtempSync(join(tmpdir(), "omo-memory-status-empty-"))
    roots.push(root)
    const paths = buildIdentityPaths(root, "agent-empty")
    const context = createMemoryIdentityContext({
      identity: "agent-empty",
      identityPaths: paths,
      binding: { identity: "agent-empty", repoPathHash: "hash", boundAt: 1 },
    })
    const recorder = recordingUi()

    const result = await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
    })

    expect(recorder.statusCalls).toEqual([])
    expect(recorder.notifications).toEqual([])
    expect(result.notified).toBe(false)
  }, 30_000)

  test("#given a committed HEAD without a readable commit timestamp #when refresh runs #then no footer appears", async () => {
    const fakeRepo: GitRepoForStatus = {
      head: async () => "abcdef1234567890",
      headCommitTimestamp: async () => null,
      ...committedFiles({ "system/persona.md": "persona body" }),
      status: async () => "",
    }
    const context = createMemoryIdentityContext({
      identity: "fake-agent",
      identityPaths: buildIdentityPaths("/tmp/nonexistent", "fake-agent"),
      binding: { identity: "fake-agent", repoPathHash: "hash", boundAt: 1 },
    })
    const recorder = recordingUi()

    const result = await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: fakeRepo,
    })

    expect(recorder.statusCalls).toEqual([])
    expect(result.notified).toBe(false)
  }, 30_000)

  test("#given a commit timestamp later than the system clock #when refresh runs #then no footer appears", async () => {
    const fakeRepo: GitRepoForStatus = {
      head: async () => "abcdef1234567890",
      headCommitTimestamp: async () => Date.parse("2026-08-10T00:02:00.000Z") / 1000,
      ...committedFiles({}),
      status: async () => "",
    }
    const context = createMemoryIdentityContext({
      identity: "fake-agent",
      identityPaths: buildIdentityPaths("/tmp/nonexistent", "fake-agent"),
      binding: { identity: "fake-agent", repoPathHash: "hash", boundAt: 1 },
    })
    const recorder = recordingUi()

    await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
      gitRepo: fakeRepo,
      now: () => Date.parse("2026-08-10T00:01:30.000Z"),
    })

    expect(recorder.statusCalls).toEqual([])
  }, 30_000)

  test("#given system files with non-system markdown excluded #when refresh estimates tokens #then only system/**/*.md counts", async () => {
    const content = renderMemoryFile({ description: "Large" }, "C".repeat(199_930))
    const { repoPath } = await createFixtureRepo([
      { relativePath: "system/persona.md", content },
      { relativePath: "notes.md", content },
      { relativePath: "journal/entry.md", content },
    ])
    const context = contextFor(repoPath)
    const recorder = recordingUi()

    const result = await refreshMemoryStatus({
      context,
      ui: recorder.ui,
      compileWarnTokens: 30_000,
      alreadyNotified: false,
    })

    expect(result.notified).toBe(true)
    const message = recorder.notifications[0]?.message ?? ""
    const match = message.match(/~(\d+)/)
    const estimate = match ? Number(match[1]) : NaN
    expect(estimate).toBeGreaterThanOrEqual(30_000)
    expect(estimate).toBeLessThanOrEqual(50_001)
  }, 30_000)
})

describe("estimateSystemTokensCached", () => {
  function countingRepo(overrides: Partial<GitRepoForStatus> = {}): GitRepoForStatus & { calls: number } {
    const files = committedFiles({
      "system/persona.md": renderMemoryFile({ description: "Persona" }, "x".repeat(400)),
      "system/notes.txt": "",
      "docs/readme.md": "",
    })
    const repo = {
      calls: 0,
      async lsTreeBlobs() {
        repo.calls += 1
        return files.lsTreeBlobs()
      },
      async readBlobs(oids: readonly string[]) {
        repo.calls += 1
        return files.readBlobs(oids)
      },
      ...overrides,
    } as GitRepoForStatus & { calls: number }
    return repo
  }

  test("pressure restores a log-only rule one millisecond before its end after a later redraw", async () => {
    // given
    const end = Date.parse("2028-03-01T00:00Z")
    const op = { op: "add", t: 1, id: "1111111111", text: "Check [until 2028-02-29]", scope: "global" } as const
    const picture = draw(undefined, [op], [], 3, end)
    expect(picture).not.toContain(op.text)
    const repo = countingRepo(committedFiles({ [AGREEMENTS_PATH]: picture, [AGREEMENTS_LOG_PATH]: line(op) + "\n" }))
    const cache = new Map<string, number>()
    const clock = spyOn(Date, "now").mockReturnValue(end)
    try {
      // when
      const expired = await estimateSystemTokensCached(repo, "head", cache)
      clock.mockReturnValue(end - 1)
      // then
      expect(await estimateSystemTokensCached(repo, "head", cache)).toBeGreaterThan(expired)
      expect(await estimateSystemTokensCached(repo, "head", new Map())).toBeGreaterThan(expired)
    } finally {
      clock.mockRestore()
    }
  })

  test("pressure recovers an ended agreement when the clock rolls back", async () => {
    // given
    const repo = countingRepo(
      committedFiles({
        [AGREEMENTS_LOG_PATH]:
          line({ op: "add", t: 1, id: "1111111111", text: "Check [until 2028-02-29]", scope: "global" }) + "\n",
      }),
    )
    const cache = new Map<string, number>()
    const end = Date.parse("2028-03-01T00:00Z")
    const clock = spyOn(Date, "now").mockReturnValue(end - 1)
    try {
      // when
      const before = await estimateSystemTokensCached(repo, "head", cache)
      clock.mockReturnValue(end)
      const after = await estimateSystemTokensCached(repo, "head", cache)
      clock.mockReturnValue(end - 1)
      // then
      expect(after).toBeLessThan(before)
      expect(await estimateSystemTokensCached(repo, "head", cache)).toBe(before)
    } finally {
      clock.mockRestore()
    }
  })

  test("#given the same commit twice #when the estimate is requested #then the second answer is the first one and nothing is re-read", async () => {
    // given - a commit is immutable, so re-reading it can only produce the number already known
    const repo = countingRepo()
    const cache = new Map<string, number>()

    // when
    const first = await estimateSystemTokensCached(repo, "head-1", cache)
    const callsAfterFirst = repo.calls
    const second = await estimateSystemTokensCached(repo, "head-1", cache)

    // then
    expect(second).toBe(first)
    expect(first).toBe(await estimateSystemTokens(countingRepo(), "head-1"))
    expect(repo.calls).toBe(callsAfterFirst)
  })

  test("#given a different commit #when the estimate is requested #then it is computed again rather than served from the other commit", async () => {
    // given
    const repo = countingRepo()
    const cache = new Map<string, number>()

    // when
    await estimateSystemTokensCached(repo, "head-1", cache)
    const callsAfterFirst = repo.calls
    await estimateSystemTokensCached(repo, "head-2", cache)

    // then
    expect(repo.calls).toBeGreaterThan(callsAfterFirst)
  })

  test("#given the tree cannot be read #when the estimate is requested #then the failure surfaces and is never cached as zero", async () => {
    // given - answering 0 would report "no pressure" for a repository whose pressure is unknown,
    // silencing the advisory exactly when it cannot be trusted
    let attempts = 0
    const repo = countingRepo({
      async lsTreeBlobs(): Promise<never> {
        attempts += 1
        throw new Error("tree unreadable")
      },
    })
    const cache = new Map<string, number>()

    // when / then
    await expect(estimateSystemTokensCached(repo, "head-1", cache)).rejects.toThrow("tree unreadable")
    expect(cache.has("head-1")).toBe(false)
    await expect(estimateSystemTokensCached(repo, "head-1", cache)).rejects.toThrow("tree unreadable")
    expect(attempts).toBe(2)
  })

  test("#given a system file holding invalid UTF-8 #when the estimate is requested #then it counts the decoded text the model is shown", async () => {
    // given - three invalid bytes decode to three U+FFFD, nine bytes, not the three git stored
    const repo = countingRepo(
      committedFiles({
        "system/persona.md": renderMemoryFile(
          { description: "Persona" },
          new TextDecoder().decode(new Uint8Array([0xff, 0xfe, 0x80])),
        ),
      }),
    )

    // when
    const estimate = await estimateSystemTokensCached(repo, "head-1", new Map())

    // then
    expect(estimate).toBe(Math.floor((70 + 9) / 4))
  })
})
