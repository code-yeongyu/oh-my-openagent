import { describe, expect, test, afterEach } from "bun:test"
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { realpathSync } from "node:fs"

import { mkdir } from "../fs/resilient"
import { buildIdentityPaths, type MemoryIdentityPaths } from "../identity"
import { TranscriptJournal, transcriptOriginOf, transcriptSenderOf, type TranscriptEntry } from "../journal"
import { serializeFactsPayload } from "./payload-cap"
import { FactsQueue, factsQueuePaths, type FactsEnqueueRequest } from "./queue"
import { removeTree } from "../../../../test-support/remove-tree"

const IDENTITY = "facts-queue-agent"
const CONVERSATION = "conversation-alpha"
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

async function identityFixture(): Promise<MemoryIdentityPaths> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-facts-queue-")))
  tempDirs.push(dir)
  return buildIdentityPaths(join(dir, "memory"), IDENTITY)
}

function entry<Kind extends "user" | "assistant">(kind: Kind, messageId: string, text: string) {
  return {
    kind,
    text,
    captured_at: "2026-01-01T00:00:00.000Z",
    source_line_id: `${messageId}:${kind}`,
    source_message_id: messageId,
  }
}

/** Canonical journal: user/assistant pairs m1..mN in positional order. */
function journal(count: number): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []
  for (let index = 1; index <= count; index += 1) {
    entries.push(entry("user", `m${index}`, `ask ${index}`))
    entries.push(entry("assistant", `m${index}`, `answer ${index}`))
  }
  return entries
}

function request(
  entries: readonly TranscriptEntry[],
  overrides: Partial<FactsEnqueueRequest> = {},
): FactsEnqueueRequest {
  return {
    identity: IDENTITY,
    sessionId: "session-1",
    conversationId: CONVERSATION,
    entries,
    ...overrides,
  }
}

function clockFrom(start: number): () => Date {
  let tick = start
  return () => new Date((tick += 1000))
}

async function queueFileNames(paths: MemoryIdentityPaths): Promise<string[]> {
  const names = await readdir(paths.factsQueue).catch(() => [])
  return names.filter((name) => name.endsWith(".json") && name !== "consumed.json" && name !== "claims.json").sort()
}

describe("facts queue reconcile", () => {
  test("a shorter journal retaining the old endpoint queues all three new pairs", async () => {
    // given
    const paths = await identityFixture()
    const queue = new FactsQueue({ identityPaths: paths, now: clockFrom(0) })
    const journalDir = join(paths.transcripts, CONVERSATION)
    const original = new TranscriptJournal({ journalDir })
    await original.append(journal(3))
    await queue.enqueue(request(await original.readEntries()))
    await queue.markConsumed(await queue.listPending())
    await removeTree(journalDir)
    const rebuilt = new TranscriptJournal({ journalDir })
    await rebuilt.append(journal(3).slice(-2))

    // when
    for (const count of [4, 5, 6]) {
      await rebuilt.append(journal(count).slice(-2))
      await queue.enqueue(request(await rebuilt.readEntries()))
    }

    // then
    const pending = await queue.listPending()
    expect(pending.map((batch) => batch.entries.map((row) => row.source_message_id))).toEqual([
      ["m4", "m4"],
      ["m5", "m5"],
      ["m6", "m6"],
    ])
  })

  test("#given a queue file written by an older reader #when reopening #then only live rows reach extraction", async () => {
    const paths = await identityFixture()
    const queue = new FactsQueue({ identityPaths: paths })
    const live = entry("user", "now", "Use white paper")
    await queue.enqueue(request([live]))
    const [name] = await queueFileNames(paths)
    if (!name) throw new Error("missing queue file")
    const path = join(paths.factsQueue, name)
    const original = JSON.parse(await readFile(path, "utf8"))
    const old = { ...entry("assistant", "old", "Use black paper"), recovered: true }
    await writeFile(path, JSON.stringify({ ...original, lead: old, entries: [old, live] }))

    const [pending] = await queue.listPending()
    expect(pending?.entries).toEqual([live])
    expect(pending?.lead).toBeUndefined()
    await writeFile(path, JSON.stringify({ ...original, entries: [old] }))
    expect(await queue.listPending()).toEqual([])
  })

  test("5.1.207 expanded text stays unchanged and unknown in both journal and queue", async () => {
    // given
    const paths = await identityFixture()
    await mkdir(paths.factsQueue, { recursive: true })
    const file = factsQueuePaths(paths).entryPath(CONVERSATION, "m1", new Date(0))
    const raw = `{
      "version":1,"identity":"facts-queue-agent","sessionId":"s","conversationId":"conversation-alpha",
      "enqueuedAt":"1970-01-01T00:00:00.000Z",
      "range":{"start_message_id":"m1","end_message_id":"m1","start_line":0,"end_snapshot_line":1},
      "entries":[{"kind":"user","text":"expanded","captured_at":"2026-01-01T00:00:00Z","source_message_id":"m1","source_line_id":"m1:user"}]
    }`
    await writeFile(file, raw)
    const store = new TranscriptJournal({ journalDir: join(paths.transcripts, CONVERSATION) })
    await mkdir(store.options.journalDir, { recursive: true })
    const original = JSON.stringify(JSON.parse(raw).entries[0]) + "\n"
    await writeFile(store.transcriptPath, original)
    const queue = new FactsQueue({ identityPaths: paths })

    // when
    const result = await store.reconcile([{ kind: "user", messageId: "m1", text: "/review", origin: "person" }])
    const rows = await store.readEntries()
    const enqueue = await queue.enqueue(request(rows))
    const [batch] = await queue.listPending()

    // then
    expect(result).toEqual({ appended: 0, skipped: 1 })
    expect(enqueue.enqueued).toBe(false)
    expect(rows).toEqual(JSON.parse(raw).entries)
    expect(batch?.entries).toEqual(rows)
    expect(rows.map(transcriptOriginOf)).toEqual(["unknown"])
    expect(await readFile(store.transcriptPath, "utf8")).toBe(original)
    expect(batch?.entries.map(transcriptOriginOf)).toEqual(["unknown"])
    expect(batch?.entries[0]).not.toHaveProperty("origin")
    expect(batch?.entries[0]).not.toHaveProperty("sent_at")
    expect(await readFile(file, "utf8")).toBe(raw)
  })

  test("invalid attribution in a queue row and lead loses authority without losing the batch", async () => {
    // given
    const paths = await identityFixture()
    const queue = new FactsQueue({ identityPaths: paths, now: clockFrom(0) })
    const result = await queue.enqueue(request(journal(1)))
    if (!result.enqueued) throw new Error("missing batch")
    const file = factsQueuePaths(paths).entryPath(CONVERSATION, "m1", new Date(result.entry.enqueuedAt))
    const lead = entry("user", "m0", "previous")
    const reply = entry("user", "m1", "ok")
    const marked = entry("user", "m3", "<hc>ok")
    const automated = entry("user", "m4", "ok")
    const sender = { id: "token=fixture-value", label: "reviewer password=fixture-value", extra: "omit" }
    const next = { ...entry("user", "m2", "more"), origin: "person" as const, sender }
    const store = new TranscriptJournal({ journalDir: join(paths.transcripts, CONVERSATION) })
    await store.append([next])
    const damaged = JSON.stringify({
      ...result.entry,
      lead: { ...lead, origin: "person", sender: { id: 1 } },
      entries: [
        { ...reply, origin: "invalid", sender: { id: "external" } },
        { ...next, sent_at: "invalid" },
        { ...marked, origin: "person" },
        { ...automated, origin: "agent", sender: null },
      ],
    })
    const stored = JSON.parse(damaged)
    await writeFile(file, damaged)

    // when
    const [batch] = await queue.listPending()
    if (!batch?.lead) throw new Error("missing batch lead")
    const payload = JSON.parse(
      serializeFactsPayload({
        version: 1,
        identity: IDENTITY,
        today: "2026-01-01",
        entries: [batch],
        knownPeople: [],
        primaryHuman: { slug: "human", aliases: [] },
      }),
    )

    const snapshot = await store.captureReflectionSnapshot()

    // then
    const masked = { ...next, sender: { id: "***", label: "reviewer ***" } }
    expect(await store.readEntries()).toEqual([next])
    expect(snapshot?.entries).toEqual([masked])
    expect(batch.lead).toEqual(stored.lead)
    expect(batch.entries).toEqual(stored.entries)
    expect(transcriptOriginOf(batch.lead)).toBe("unknown")
    expect(transcriptSenderOf(batch.lead)).toBeUndefined()
    expect(batch.entries.map(transcriptSenderOf)).toEqual([undefined, next.sender, undefined, undefined])
    expect(payload.entries[0].entries).toEqual([
      { ...reply, origin: "unknown" },
      masked,
      { ...marked, origin: "agent" },
      { ...automated, origin: "agent" },
    ])
  })

  test("#given a crashed owner leaves its claim #when a fresh process retries #then only expiry permits reclaim and the old owner cannot release it", async () => {
    let now = Date.parse("2026-01-01T00:00:00.000Z")
    const paths = await identityFixture()
    const crashed = new FactsQueue({ identityPaths: paths, now: () => new Date(now) })
    await crashed.enqueue(request(journal(2)))
    const entries = await crashed.listPending()
    expect(await crashed.claim(entries, "crashed-owner")).toHaveLength(1)

    const recovered = new FactsQueue({ identityPaths: paths, now: () => new Date(now) })
    expect(await recovered.claim(entries, "next-owner")).toHaveLength(0)
    now += 15 * 60_000
    expect(await recovered.claim(entries, "next-owner")).toHaveLength(0)
    now += 1
    expect(await recovered.claim(entries, "next-owner")).toHaveLength(1)
    await crashed.releaseClaim(entries, "crashed-owner")
    expect(await recovered.claim(entries, "third-owner")).toHaveLength(0)
    await recovered.releaseClaim(entries, "next-owner")
    expect(await recovered.claim(entries, "third-owner")).toHaveLength(1)
  })

  test("#given a leftover queue file with no completion #when reconcile runs #then it is listed as launchable", async () => {
    // given
    const paths = await identityFixture()
    const queue = new FactsQueue({ identityPaths: paths, now: clockFrom(0) })
    await queue.enqueue(request(journal(2)))

    // when: a fresh process (crash recovery) reads the durable queue
    const recovered = new FactsQueue({ identityPaths: paths, now: clockFrom(90_000) })
    const launchable = await recovered.listPending()

    // then
    expect(launchable).toHaveLength(1)
    expect(launchable[0]?.conversationId).toBe(CONVERSATION)
    expect(launchable[0]?.entries).toHaveLength(4)
  })

  test("#given a malformed queue file #when listPending runs #then it is ignored instead of throwing", async () => {
    // given
    const paths = await identityFixture()
    const queue = new FactsQueue({ identityPaths: paths, now: clockFrom(0) })
    await queue.enqueue(request(journal(2)))
    await writeFile(join(paths.factsQueue, "20260101T000000000Z-deadbeefcafe-12345678.json"), "{ not json")

    // when
    const pending = await queue.listPending()

    // then
    expect(pending).toHaveLength(1)
  })

  test("#given consumed entries #when markConsumed runs #then the files are deleted and the watermark records the endpoint", async () => {
    // given
    const paths = await identityFixture()
    const queue = new FactsQueue({ identityPaths: paths, now: clockFrom(0) })
    await queue.enqueue(request(journal(2)))
    const pending = await queue.listPending()

    // when
    await queue.markConsumed(pending)

    // then
    expect(await queueFileNames(paths)).toHaveLength(0)
    const consumed: unknown = JSON.parse(await readFile(factsQueuePaths(paths).consumedPath, "utf8"))
    expect(consumed).toMatchObject({
      version: 1,
      consumed: { [CONVERSATION]: { end_message_id: "m2" } },
    })
  })
})
