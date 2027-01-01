import { afterEach, expect, test } from "bun:test"
import { appendFile, mkdtemp, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildIdentityPaths, FactsQueue, TranscriptJournal, validateAgreementSource } from "@oh-my-opencode/memory-core"
import { computeUnreflectedVolumeFast, loadConversations } from "./dream-selector"
import { createMemoryFactsWiring } from "./facts-wiring"
import { createMemoryJournalWiring } from "./journal-wiring"
import { createShutdownDrain, shutdownDeadlineAt } from "./shutdown-drain"
import { rmEfaultTolerant } from "./teardown.test-support"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rmEfaultTolerant(root, { recursive: true, force: true })
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "journal-recovered-"))
  roots.push(root)
  const identityPaths = buildIdentityPaths(root, "train")
  const options = { identityPaths, identity: "train" }
  const wiring = createMemoryJournalWiring(options)
  const queue = new FactsQueue({ identityPaths })
  const facts = createMemoryFactsWiring({ ...options, factsEnabled: () => true })
  const selector = {
    transcriptsDir: identityPaths.transcripts,
    autoSelectMax: 5,
    autoSelectMaxBytes: 150000,
    now: () => new Date(),
  }
  return { wiring, facts, queue, selector }
}

function message(id: string, role: string, content: string) {
  return {
    type: "message",
    id,
    message: { role, content, timestamp: Date.UTC(2025, 0, 1) },
    inputAttribution: "user",
    inputUnchanged: true,
  }
}

function session(id: string, history: unknown[], current: unknown[]) {
  return {
    sessionManager: { getSessionId: () => id, getFullBranch: () => [...history, ...current], getBranch: () => current },
  }
}

test("#given ten long compacted conversations #when each settles once #then only the window and new turn reach background work", async () => {
  const { wiring, facts, queue, selector } = await setup()
  const history = Array.from({ length: 4999 }, (_, i) =>
    message(String(i), i % 5 < 2 ? "user" : "assistant", "Train " + i),
  )
  const kept = message("last", "assistant", "Ready")
  for (let i = 0; i < 10; i++) {
    const id = "travel" + i
    const current = [kept]
    const ctx = session(id, history, current)
    await wiring.catchUpSession(ctx)
    current.push(message("ask", "user", "Platform?"), message("answer", "assistant", "Seven"))
    await wiring.reconcileSession(ctx)
    await facts.onSettled(id)
    wiring.release(id)
  }

  const pending = await queue.listPending()
  expect(pending.map((batch) => batch.entries.length)).toEqual(Array(10).fill(3))
  const journal = wiring.journalFor("travel0")
  expect(await journal.readEntries()).toHaveLength(5002)
  expect((await journal.getState()).steps_since_last_successful_reflection).toBe(2)
  expect((await journal.captureReflectionSnapshot())?.entries.map((row) => row.source_message_id)).toEqual([
    "last",
    "ask",
    "answer",
  ])
  for (let pass = 0; pass < 2; pass++) expect(await computeUnreflectedVolumeFast(selector)).toBeLessThanOrEqual(8192)
  const conversations = await loadConversations(selector.transcriptsDir)
  expect(conversations.map((c) => c.entries.length)).toEqual(Array(10).fill(3))
})

test("#given a 2025 instruction later reversed #when leaving before speaking #then the old instruction cannot become an agreement", async () => {
  const { wiring, facts, queue } = await setup()
  const id = "station"
  const ctx = session(
    id,
    [message("west", "user", "Always use the west entrance"), message("east", "user", "Use the east entrance instead")],
    [message("now", "assistant", "Understood")],
  )
  await wiring.catchUpSession(ctx)
  const journal = wiring.journalFor(id)
  expect((await journal.readEntries())[0]).toMatchObject({ origin: "person", sent_at: "2025-01-01T00:00:00.000Z" })

  const drain = createShutdownDrain({
    steps: {
      flushJournal: (_id, signal) => journal.flush(signal),
      enqueueFinalDelta: async (key, signal) => {
        await facts.enqueueSettled(key, signal)
      },
      flushSkillsUsage: async () => {},
    },
  })
  await drain.run({ sessionId: id, reason: "resume", deadlineAt: shutdownDeadlineAt(Date.now) })
  const entries = await queue.listPending()
  const payload = {
    version: 1 as const,
    identity: "train",
    today: "2027-01-01",
    primaryHuman: { slug: "human" as const, aliases: [] },
    knownPeople: [],
    entries,
  }
  expect(() =>
    validateAgreementSource({ action: "new", source: { sessionId: id, messageId: "west" } }, payload),
  ).toThrow()
  expect(entries[0]?.entries.map((row) => row.source_message_id)).toEqual(["now"])
})

test("#given pending work before a gap and two missed turns inside the window #when restarting #then both cursors keep the pending and missed turns once", async () => {
  const { wiring, facts, queue, selector } = await setup()
  const id = "tickets"
  const pending = message("pending", "assistant", "Reserved")
  const earlier = message("old", "assistant", "Old".repeat(50000))
  const current = [
    message("a", "user", "Day?"),
    message("b", "assistant", "Monday"),
    message("c", "user", "Time?"),
    message("d", "assistant", "Noon"),
  ]
  await wiring.reconcileSession(session(id, [], [pending]))
  const ctx = session(id, [pending, earlier], current)

  await wiring.catchUpSession(ctx)
  wiring.release(id)
  await wiring.catchUpSession(ctx)
  const journal = new TranscriptJournal({ journalDir: join(selector.transcriptsDir, id) })
  const snapshot = await journal.captureReflectionSnapshot()
  if (!snapshot) throw new Error("missing pending work")
  await facts.enqueueSettled(id)
  const queued = await queue.listPending()
  const wanted = ["pending", "a", "b", "c", "d"]
  expect(snapshot.entries.map((row) => row.source_message_id)).toEqual(wanted)
  expect(queued[0]?.entries.map((row) => row.source_message_id)).toEqual(wanted)
  expect(queued[0]?.range.end_snapshot_line).toBe(6)
  expect(snapshot.end_snapshot_line).toBe(6)
  await journal.finalizeReflection(snapshot, true)
  expect((await journal.getState()).reflected_through_byte_offset).toBe((await stat(journal.transcriptPath)).size)
  await queue.markConsumed(queued)
  expect(await journal.captureReflectionSnapshot()).toBeNull()
  expect((await facts.enqueueSettled(id)).enqueued).toBe(false)
})

test("#given only an old proposal #when a current reply arrives #then the proposal is neither new work nor consent context", async () => {
  const { wiring, facts, queue, selector } = await setup()
  const id = "map"
  const history = [message("proposal", "assistant", "Store the route?")]
  await wiring.catchUpSession(session(id, history, []))
  expect(await wiring.journalFor(id).captureReflectionSnapshot()).toBeNull()
  expect((await facts.enqueueSettled(id)).enqueued).toBe(false)
  expect(await computeUnreflectedVolumeFast(selector)).toBe(0)
  expect(await computeUnreflectedVolumeFast(selector)).toBe(0)
  await wiring.catchUpSession(session(id, history, [message("reply", "user", "Yes")]))
  await facts.enqueueSettled(id)
  const [batch] = await queue.listPending()
  expect(batch?.entries[0]).toMatchObject({ source_message_id: "reply", origin: "person" })
  expect(batch?.lead).toBeUndefined()
})

test("#given a stop after appending live rows but before writing state #when the dream checks volume #then only live bytes count", async () => {
  const { wiring, selector } = await setup()
  const journal = wiring.journalFor("bus")
  await journal.reconcile([{ kind: "assistant", messageId: "first", textBlocks: ["First"] }])
  const snapshot = await journal.captureReflectionSnapshot()
  if (!snapshot) throw new Error("missing first row")
  await journal.finalizeReflection(snapshot, true)
  const row = {
    kind: "assistant",
    captured_at: "2027-01-01T00:00:00Z",
    source_message_id: "last",
    source_line_id: "last:assistant",
    text: "x".repeat(9000),
  }
  const live = JSON.stringify(row) + "\n"
  await appendFile(
    journal.transcriptPath,
    JSON.stringify({ ...row, source_message_id: "gap", source_line_id: "gap:assistant", recovered: true }) +
      "\n" +
      live,
  )

  expect(await computeUnreflectedVolumeFast(selector)).toBe(Buffer.byteLength(live))
  expect((await loadConversations(selector.transcriptsDir, 1))[0]?.newestMessageId).toBe("last")
})

test("#given older pending work with newly caught up history #when choosing one recent journal #then the more recent live message wins", async () => {
  const { wiring, selector } = await setup()
  const append = async (id: string, year: number, recovered?: true) =>
    wiring.journalFor(id).append([
      {
        kind: "assistant",
        captured_at: year + "-01-01T00:00:00Z",
        source_message_id: String(year),
        source_line_id: year + ":assistant",
        text: "Train " + year,
        recovered,
      },
    ])
  await append("older", 2024)
  await append("newer", 2026)
  await append("older", 2027, true)

  const conversations = await loadConversations(selector.transcriptsDir, 1)
  expect(conversations.map((c) => c.conversationId)).toEqual(["newer"])
})

test("#given two pending replies #when an older line is found #then the first and later dream probes match the window alone", async () => {
  const measure = async (history: unknown[]) => {
    const { wiring, selector } = await setup()
    const current = ["a", "b"].map((id) => message(id, "assistant", id.repeat(4000)))
    await wiring.reconcileSession(session("train", [], current))
    await wiring.catchUpSession(session("train", history, current))
    return [await computeUnreflectedVolumeFast(selector), await computeUnreflectedVolumeFast(selector)]
  }
  const control = await measure([])
  expect(control[0]).toBe(8001)
  expect(await measure([message("old", "assistant", "Pack pencils")])).toEqual(control)
})

test("#given a window starting with a question #when older history is found #then reflection gets the same bytes and only current links", async () => {
  const { wiring } = await setup()
  const current = [
    message("ask", "user", "A".repeat(130542)),
    message("ok", "assistant", "Ok"),
    message("next", "user", "Where?"),
  ]
  await wiring.reconcileSession(session("window", [], current))
  await wiring.catchUpSession(session("full", [message("00000001", "assistant", "Earlier")], current))
  const journal = wiring.journalFor("full")
  expect((await journal.getState()).unreflected_bytes).toBe(
    (await wiring.journalFor("window").getState()).unreflected_bytes,
  )
  expect(
    (await journal.captureReflectionSnapshot())?.entries.map((row) =>
      row.kind === "user" ? row.previous_message_id : undefined,
    ),
  ).toEqual([undefined, undefined, "ok"])
})

test("#given an offset without a saved size #when recovery stops after append #then old lines cannot lift the dream above its threshold", async () => {
  const { wiring, selector } = await setup()
  const journal = wiring.journalFor("platform")
  await journal.reconcile([{ kind: "assistant", messageId: "live", textBlocks: ["Hi"] }])
  const size = (await stat(journal.transcriptPath)).size
  await writeFile(journal.statePath, JSON.stringify({ reflected_through_byte_offset: 0 }))
  const [live] = await journal.readEntries()
  await appendFile(
    journal.transcriptPath,
    JSON.stringify({
      ...live,
      source_message_id: "old",
      source_line_id: "old:assistant",
      recovered: true,
      text: "x".repeat(9000),
    }) + "\n",
  )
  expect(await computeUnreflectedVolumeFast(selector)).toBe(size)
})
