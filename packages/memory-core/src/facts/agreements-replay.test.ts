import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "../fs/resilient"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { decideCommand } from "../agreements/decide"
import { sourceEventKey } from "../agreements/events"
import { ledgerInput, renderChange, type Images } from "../agreements/images"
import { agreementId, parseAgreementsLedger } from "../agreements/format"
import { refuseAgreementsViolation } from "../tools/agreements-write-guard"
import { parseAgreementRecord } from "../agreements/record"
import { AGREEMENTS_PATH, DEFAULT_AGREEMENTS_POLICY, type AgreementExtractionRecord } from "../agreements/types"
import { GitMemoryRepo } from "../git"
import { parseMemoryFile } from "../memfs"
import { renderAgreementsTarget } from "./agreements-target"
import { applyFactsBatch } from "./extraction"

const TEXT = "Run the relevant tests before reporting completion"
const DATE = "2026-10-01"
const AUTHOR = { agentId: "fixture", authorName: "Fixture" }
const record = (messageId: string, sessionId = "session-a") => ({
  action: "new" as const,
  applies: "global" as const,
  text: TEXT,
  date: DATE,
  source: { sessionId, messageId },
})

const correction = (messageId: string, sessionId = "session-a") => ({
  action: "reaffirm" as const,
  id: agreementId(TEXT),
  date: DATE,
  source: { sessionId, messageId },
})

function agreementItemsOf(picture: string) {
  return parseAgreementsLedger(parseMemoryFile(picture).body).items
}

function simulation(initial?: string, maxItems = 128) {
  let images: Images = { picture: initial, log: undefined }
  const apply = (...inputs: AgreementExtractionRecord[]) => {
    const records = inputs.map((record) =>
      record.source
        ? {
            ...record,
            source: { ...record.source, sentAt: record.source.sentAt ?? record.date + "T12:00:00Z" },
          }
        : record,
    )
    const target = renderAgreementsTarget(images, records, { ...DEFAULT_AGREEMENTS_POLICY, maxItems })
    images = target.images ?? images
    return images.picture ? agreementItemsOf(images.picture) : []
  }
  const command = (op: "drop" | "ack", id: string) => {
    images = renderChange(images, decideCommand(ledgerInput(images).ops, { op, id }, Date.parse(DATE)))
  }
  const receipts = () => parseAgreementsLedger(parseMemoryFile(images.picture ?? "").body).receipts
  return { apply, command, receipts, state: () => images }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "agreement-replay-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "system"))
  return { root, path: join(root, AGREEMENTS_PATH) }
}

test("one message counts once across batches and session aliases, separate messages count on one day", () => {
  // given
  const { apply, state } = simulation()
  const id = apply(record("initial"), record("initial"))[0]?.id ?? ""
  const breach = { ...correction("one"), id }
  // when
  expect(apply(breach, breach)[0]?.n).toBe(1)
  const before = state()
  expect(apply({ ...correction("one", "alias"), id })[0]?.n).toBe(1)
  // then
  expect(state()).toEqual(before)
  expect(apply({ ...correction("two"), id }, { ...correction("three"), id })[0]).toMatchObject({
    n: 3,
    status: "needs-human",
  })
})

test("legacy dates alone do not identify a message and do not alias a timed breach", () => {
  // given
  const { apply } = simulation()
  const { source: _source, ...legacy } = record("unused")
  // when
  expect(apply(legacy)).toEqual([])
  const id = apply(record("initial"))[0]?.id ?? ""
  const breach = { action: "reaffirm", id, date: DATE } as const
  // then
  expect(apply(breach, breach)[0]?.n).toBe(0)
  expect(apply({ ...correction("one"), id }, breach)[0]?.n).toBe(1)
})

test("migration remembers the released source across later corrections and acknowledgement", () => {
  // given
  const id = agreementId(TEXT)
  const key = sourceEventKey(id, correction("one").source)
  const initial =
    "---\ndescription: Agreements\n---\n- [global] " + TEXT + " <!-- n: 1 -->\n<!-- agreement-event: " + key + " -->\n"
  const { apply, command, receipts } = simulation(initial)
  // when
  expect(apply(correction("one"), correction("two"))[0]?.n).toBe(2)
  command("ack", id)
  // then
  expect(apply(correction("one"), correction("two"))[0]?.n).toBe(0)
  expect(receipts()).toHaveLength(2)
  expect(apply(correction("three"))[0]?.n).toBe(1)
})

test("rewording adds both released keys, and repetitions after drop leave the log untouched", () => {
  // given
  const { apply, command, receipts, state } = simulation()
  const id = apply(record("one"))[0]?.id ?? ""
  const text = "Run every relevant test before reporting completion"
  const alias = { ...record("three"), text, date: "2026-10-03" }
  // when
  expect(apply({ ...correction("two"), id, text, date: "2026-10-02" }, alias)[0]?.n).toBe(1)
  expect(receipts()).toHaveLength(6)
  command("drop", id)
  const before = state()
  // then
  expect(apply(record("one"), alias)).toEqual([])
  expect(state()).toEqual(before)
  expect(apply({ ...record("later"), date: "2026-10-04" })[0]?.n).toBe(0)
})

test("an eviction retains receipts and prevents replay within and across batches", () => {
  // given
  const { apply, state, receipts } = simulation(undefined, 1)
  const first = record("one")
  const next = { ...record("two"), text: "Keep the fixture isolated", date: "2026-10-02" }
  // when
  expect(apply(first, next, first)[0]?.text).toBe(next.text)
  const before = state()
  // then
  expect(apply(first)[0]?.text).toBe(next.text)
  expect(state()).toEqual(before)
  expect(receipts()).toHaveLength(4)
})

test("source identity survives the extraction parser", () => {
  expect(parseAgreementRecord(record("turn-1"), 0)).toEqual(record("turn-1"))
})

test("a receipt-only dropped ledger cannot be deleted or edited through memory tools", async () => {
  // given
  const { path, root } = await fixture()
  const dropped = "---\ndescription: Agreements\n---\n<!-- agreement-event: " + "b".repeat(64) + " -->\n"
  const repo = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: dropped }] })
  const forged = "<!-- agreement-event: " + "a".repeat(64) + " -->"
  for (const content of [
    undefined,
    "---\ndescription: Agreements\n---\n",
    dropped + forged + "\n",
    dropped.replace(/<!-- agreement-event: [0-9a-f]{64} -->/, forged),
  ]) {
    // when
    if (content === undefined) await rm(path)
    else await writeFile(path, content)
    // then
    expect(await refuseAgreementsViolation(repo, [AGREEMENTS_PATH])).toContain("/agreements")
    expect(await readFile(path, "utf8")).toBe(dropped)
  }
})

function timed(messageId: string, date = "2026-10-03") {
  const input = record(messageId)
  return { ...input, source: { ...input.source, sentAt: date + "T12:00:00Z" } }
}

test("independent committed batches replay one event without a second increment", async () => {
  // given
  const { root } = await fixture()
  const repo = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: "---\ndescription: Fixture\n---\n" }] })
  const initial = { batchId: randomUUID(), records: [], agreements: [timed("initial")] }
  expect((await applyFactsBatch(repo, initial, AUTHOR)).outcome).toBe("committed")
  expect(agreementItemsOf(await readFile(join(root, AGREEMENTS_PATH), "utf8"))[0]?.n).toBe(0)
  const id = agreementItemsOf(await readFile(join(root, AGREEMENTS_PATH), "utf8"))[0]?.id
  if (!id) throw new Error("Missing admitted rule")
  const batch = () => ({
    batchId: randomUUID(),
    records: [],
    agreements: [{ ...correction("turn-1"), id, source: timed("turn-1").source }],
  })
  // when
  expect((await applyFactsBatch(repo, batch(), AUTHOR)).outcome).toBe("committed")
  const head = await repo.head()
  // then
  expect((await applyFactsBatch(repo, batch(), AUTHOR)).outcome).toBe("no_facts")
  expect(await repo.head()).toBe(head)
  expect(agreementItemsOf(await readFile(join(root, AGREEMENTS_PATH), "utf8"))[0]?.n).toBe(1)
  expect((await repo.status()).trim()).toBe("")
})
