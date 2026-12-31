import { describe, expect, test, afterEach } from "bun:test"
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { realpathSync } from "node:fs"

import { mkdir } from "../fs/resilient"
import { buildIdentityPaths, type MemoryIdentityPaths } from "../identity"
import { transcriptOriginOf, type TranscriptEntry } from "../journal"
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
  test("a version 1 queue file without attribution reads unchanged", async () => {
    // given
    const paths = await identityFixture()
    await mkdir(paths.factsQueue, { recursive: true })
    const file = factsQueuePaths(paths).entryPath(CONVERSATION, "m1", new Date(0))
    const raw = `{
      "version":1,"identity":"facts-queue-agent","sessionId":"s","conversationId":"conversation-alpha",
      "enqueuedAt":"1970-01-01T00:00:00.000Z",
      "range":{"start_message_id":"m1","end_message_id":"m1","start_line":0,"end_snapshot_line":1},
      "entries":[{"kind":"user","text":"old","captured_at":"2026-01-01T00:00:00Z","source_message_id":"m1","source_line_id":"m1:user"}]
    }`
    await writeFile(file, raw)

    // when
    const [batch] = await new FactsQueue({ identityPaths: paths }).listPending()

    // then
    expect(batch?.entries.map(transcriptOriginOf)).toEqual(["unknown"])
    expect(batch?.entries[0]).not.toHaveProperty("origin")
    expect(batch?.entries[0]).not.toHaveProperty("sent_at")
    expect(await readFile(file, "utf8")).toBe(raw)
  })

  test("a pending legacy batch takes corrected text from the journal without republishing the range", async () => {
    // given
    const paths = await identityFixture()
    const queue = new FactsQueue({ identityPaths: paths, now: clockFrom(0) })
    const legacy = entry("user", "m1", "expanded")
    const answer = entry("assistant", "m2", "done")
    await queue.enqueue(request([legacy, answer]))
    const files = await queueFileNames(paths)
    const cursor = await queue.readCursor(CONVERSATION)

    // when
    const result = await queue.enqueue(request([{ ...legacy, text: "/review", origin: "unknown" }, answer]))
    const pending = await queue.listPending()
    const claimed = await queue.claim(pending, "owner")

    // then
    expect(result.enqueued).toBe(false)
    expect(await queueFileNames(paths)).toEqual(files)
    expect(await queue.readCursor(CONVERSATION)).toEqual(cursor)
    for (const batch of [pending, claimed]) {
      expect(batch).toHaveLength(1)
      expect(batch[0]?.entries[0]).toMatchObject({ text: "/review", origin: "unknown" })
    }
  })

  test("an empty correction at the queue endpoint cannot replay earlier messages", async () => {
    // given
    const queue = new FactsQueue({ identityPaths: await identityFixture(), now: clockFrom(0) })
    const proposal = entry("assistant", "m1", "Save?")
    const reply = entry("user", "m2", "expanded")
    await queue.enqueue(request([proposal, reply]))

    // when
    const result = await queue.enqueue(request([proposal, { ...reply, origin: "unknown", text: "" }]))

    // then
    expect(result.enqueued).toBe(false)
    const pending = await queue.listPending()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.entries.at(-1)).toMatchObject({ text: "", origin: "unknown" })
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
    const next = { ...entry("user", "m2", "more"), origin: "person" as const, sender: { id: "external" } }
    await writeFile(
      file,
      JSON.stringify({
        ...result.entry,
        lead: { ...lead, origin: "person", sender: { id: 1 } },
        entries: [
          { ...reply, origin: "invalid", sender: { id: "external" } },
          { ...next, sent_at: "invalid" },
          { ...marked, origin: "person" },
          { ...automated, origin: "agent", sender: null },
        ],
      }),
    )

    // when
    const [batch] = await queue.listPending()

    // then
    expect(batch?.lead).toEqual({ ...lead, origin: "unknown" })
    expect(batch?.entries).toEqual([
      { ...reply, origin: "unknown" },
      next,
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
