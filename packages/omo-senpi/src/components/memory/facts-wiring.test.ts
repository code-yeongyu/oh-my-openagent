import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  TranscriptJournal,
  GitMemoryRepo,
  buildDefaultSeedFiles,
  AGREEMENTS_LOG_PATH,
  line,
  projectTranscriptEntries,
  buildIdentityPaths,
  type MemoryIdentityPaths,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"

import { createMemoryFactsWiring } from "./facts-wiring"
import { realpathSync } from "node:fs"
import { rmEfaultTolerant } from "./teardown.test-support"
import { remainingTestTime, useTestTimeout } from "../../../../../test-support/test-deadline"

const IDENTITY = "facts-wiring-agent"
const SESSION = "session-alpha"
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rmEfaultTolerant(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })),
  )
})

async function fixture(): Promise<MemoryIdentityPaths> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-facts-wiring-")))
  tempDirs.push(dir)
  const paths = buildIdentityPaths(join(dir, "memory"), IDENTITY)
  await mkdir(paths.locks, { recursive: true })
  await mkdir(paths.factsQueue, { recursive: true })
  return paths
}

function entry(kind: "user" | "assistant", messageId: string): TranscriptEntry {
  return {
    kind,
    text: `${kind} ${messageId}`,
    captured_at: "2026-01-01T00:00:00.000Z",
    source_line_id: `${messageId}:${kind}`,
    source_message_id: messageId,
  }
}

/** Seeds the real journal so the wiring reads entries through TranscriptJournal. */
async function seedJournal(paths: MemoryIdentityPaths, count: number): Promise<void> {
  const journal = new TranscriptJournal({ journalDir: join(paths.transcripts, SESSION) })
  const entries: TranscriptEntry[] = []
  for (let index = 1; index <= count; index += 1) {
    entries.push(entry("user", `m${index}`), entry("assistant", `m${index}`))
  }
  await journal.append(entries)
}

async function queueFileCount(paths: MemoryIdentityPaths): Promise<number> {
  const names = await readdir(paths.factsQueue).catch(() => [] as string[])
  return names.filter((name) => name.endsWith(".json") && name !== "consumed.json" && name !== "claims.json").length
}

function wiringFor(paths: MemoryIdentityPaths, enabled: boolean) {
  return createMemoryFactsWiring({
    identity: IDENTITY,
    identityPaths: paths,
    factsEnabled: () => enabled,
  })
}

describe("facts wiring settle enqueue", () => {
  test("#given debounce four #when four settles complete #then exactly one all-pending extractor launch fires", async () => {
    useTestTimeout(30_000)
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    let launches = 0
    let signalLaunch: (() => void) | undefined
    const launched = new Promise<void>((resolve) => {
      signalLaunch = resolve
    })
    const wiring = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      debounceSettles: () => 4,
      extractor: {
        launchPending: async () => {
          launches += 1
          signalLaunch?.()
        },
        reconcilePending: async () => undefined,
      },
    })

    // when
    await wiring.onSettled(SESSION)
    await wiring.onSettled(SESSION)
    await wiring.onSettled(SESSION)
    expect(launches).toBe(0)
    await wiring.onSettled(SESSION)
    await Promise.race([
      launched,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("facts launch did not fire")), remainingTestTime()),
      ),
    ])

    // then
    expect(launches).toBe(1)
    expect(await queueFileCount(paths)).toBe(1)
  }, 30_000)

  test("#given facts enabled and a new journal delta #when settle runs #then one queue file is published", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    const wiring = wiringFor(paths, true)

    // when
    const result = await wiring.enqueueSettled(SESSION)

    // then
    expect(result.enqueued).toBe(true)
    expect(await queueFileCount(paths)).toBe(1)
  }, 30_000)

  test("#given the same cursor #when settle runs twice #then no duplicate entry is published", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    const wiring = wiringFor(paths, true)
    await wiring.enqueueSettled(SESSION)

    // when
    const duplicate = await wiring.enqueueSettled(SESSION)

    // then
    expect(duplicate.enqueued).toBe(false)
    expect(await queueFileCount(paths)).toBe(1)
  }, 30_000)

  test("#given facts disabled #when settle runs #then nothing is enqueued", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    const wiring = wiringFor(paths, false)

    // when
    const result = await wiring.enqueueSettled(SESSION)

    // then
    expect(result.enqueued).toBe(false)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)

  test("#given an empty journal #when settle runs #then nothing is enqueued", async () => {
    // given
    const paths = await fixture()
    const wiring = wiringFor(paths, true)

    // when
    const result = await wiring.enqueueSettled(SESSION)

    // then
    expect(result.enqueued).toBe(false)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)

  test("#given a pre-aborted drain signal #when final-delta enqueue is requested #then no journal read or queue mutation starts", async () => {
    const paths = await fixture()
    const controller = new AbortController()
    controller.abort()
    let journalReads = 0
    const wiring = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      createJournal: () =>
        ({
          readEntries: async () => {
            journalReads += 1
            return [entry("user", "m1")]
          },
        }) as unknown as TranscriptJournal,
    })

    const result = await wiring.enqueueSettled(SESSION, controller.signal)

    expect(result.enqueued).toBe(false)
    expect(journalReads).toBe(0)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)

  test("#given abort arrives while the final journal delta is being read #when enqueue reaches the queue boundary #then no queue mutation starts", async () => {
    const paths = await fixture()
    const controller = new AbortController()
    const wiring = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      createJournal: () =>
        ({
          readEntries: async () => {
            controller.abort()
            return [entry("user", "m1")]
          },
        }) as unknown as TranscriptJournal,
    })

    const result = await wiring.enqueueSettled(SESSION, controller.signal)

    expect(result.enqueued).toBe(false)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)
})

describe("facts wiring session_start reconcile", () => {
  test("#given an inherited queue and default debounce #when the first settled turn arrives #then the backlog launches immediately", async () => {
    const paths = await fixture()
    await seedJournal(paths, 2)
    await wiringFor(paths, true).enqueueSettled(SESSION)
    let launches = 0
    const recovered = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      extractor: {
        launchPending: async () => {
          launches += 1
        },
        reconcilePending: async () => undefined,
      },
    })
    recovered.reconcileExtractor(SESSION)
    expect(launches).toBe(0)

    await recovered.onSettled(SESSION)

    expect(launches).toBe(1)
    await recovered.onSettled(SESSION)
    expect(launches).toBe(1)
  }, 30_000)

  test("#given backlog remains after a first-turn launch #when the same session rebinds and its next real turn settles #then backlog launches again", async () => {
    const paths = await fixture()
    await seedJournal(paths, 2)
    await wiringFor(paths, true).enqueueSettled(SESSION)
    let launches = 0
    const recovered = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      extractor: {
        launchPending: async () => {
          launches += 1
        },
        reconcilePending: async () => undefined,
      },
    })
    await recovered.onSettled(SESSION)
    expect(launches).toBe(1)

    recovered.reconcileExtractor(SESSION)
    expect(launches).toBe(1)
    await recovered.onSettled(SESSION)

    expect(launches).toBe(2)
  }, 30_000)

  test("#given a leftover queue file from a crashed run #when reconcile runs #then it is reported launchable", async () => {
    // given: a settle published an entry that no extractor ever consumed
    const paths = await fixture()
    await seedJournal(paths, 2)
    await wiringFor(paths, true).enqueueSettled(SESSION)

    // when: a fresh session starts and reconciles the durable queue
    const recovered = wiringFor(paths, true)
    const launchable = await recovered.reconcilePending()

    // then
    expect(launchable).toHaveLength(1)
    expect(launchable[0]?.conversationId).toBe(SESSION)
    expect(launchable[0]?.range.end_message_id).toBe("m2")
  }, 30_000)

  test("#given facts disabled #when reconcile runs #then no leftover work is reported", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    await wiringFor(paths, true).enqueueSettled(SESSION)

    // when
    const launchable = await wiringFor(paths, false).reconcilePending()

    // then
    expect(launchable).toHaveLength(0)
  }, 30_000)

  test("#given a consumed batch #when reconcile runs #then nothing is left to relaunch", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    const wiring = wiringFor(paths, true)
    await wiring.enqueueSettled(SESSION)

    // when
    await wiring.markConsumed(await wiring.reconcilePending())

    // then
    expect(await wiring.reconcilePending()).toHaveLength(0)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)
})

test("only fresh words from the speaker about a live rule start a check on the same turn", async () => {
  // given
  const paths = await fixture()
  const repo = new GitMemoryRepo({ dir: paths.repo, agentId: IDENTITY })
  const rule = {
    op: "new",
    id: "1234567890",
    scope: "global",
    text: 'Sort the charts [about "회의록"] [except "outlines"]',
    key: "first",
    t: 1,
  } as const
  const retired = { ...rule, id: "2345678901", key: "second", text: "Review packages" }
  const ops = [
    rule,
    retired,
    { ...rule, id: "3456789012", key: "third", text: "File reports [until 2021-01-01]" },
    { op: "retire", by: "human", id: retired.id, text: retired.text, scope: retired.scope, t: 2 } as const,
  ]
  await repo.init({
    seedFiles: [
      ...buildDefaultSeedFiles(),
      { relativePath: AGREEMENTS_LOG_PATH, content: ops.map(line).join("\n") + "\n" },
    ],
  })
  const journal = new TranscriptJournal({ journalDir: join(paths.transcripts, SESSION) })
  let launches = 0,
    id = 0
  const wiring = createMemoryFactsWiring({
    identity: IDENTITY,
    identityPaths: paths,
    factsEnabled: () => true,
    extractor: { launchPending: async () => ++launches, reconcilePending: async () => undefined },
  })
  const turn = async (text: string, origin: "person" | "agent" = "person", sender?: { id: string }) => {
    const sent = new Date().toISOString()
    await journal.append(
      projectTranscriptEntries({ kind: "user", text, origin, sender, messageId: String(++id), sent_at: sent }, sent),
    )
    await wiring.onSettled(SESSION)
    return launches
  }
  // when
  expect(await turn("the packages, reports and outlines")).toBe(0)
  expect(await turn("charts", "agent")).toBe(0)
  expect(await turn("charts", "person", { id: "elsewhere" })).toBe(0)
  expect(await turn("unrelated")).toBe(1)
  // then
  expect(await turn("회의록에서도 확인해 줘.")).toBe(2)
  await wiring.onSettled(SESSION)
  expect(launches).toBe(2)
  expect(await turn("flowcharts")).toBe(2)
  expect(await turn("ＳＯＲＴ charts!")).toBe(3)
  for (const unrelated of ["the", "outlines", "packages"]) expect(await turn(unrelated)).toBe(3)
  expect(await turn("charts")).toBe(4)
  expect(await turn("unrelated")).toBe(4)
  expect(await turn("Where are the charts?")).toBe(4)
  expect(await turn("Sort the receipts.")).toBe(4)
  expect(await turn("Please sort charts from now on.")).toBe(5)
  expect(await turn("앞으로 회의록에는 표를 넣자.")).toBe(6)
})
