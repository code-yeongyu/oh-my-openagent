import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { agreementEventKey } from "../agreements/events"
import { renderAgreementsSection } from "../agreements/render"
import { agreementItemsOf, knownAgreementsOf, renderAgreementsFile } from "../agreements/ledger-file"
import { agreementId, parseAgreementsLedger } from "../agreements/format"
import { ackAgreement, dropAgreement } from "../agreements/mutate"
import { describeAgreementsToolViolation } from "../agreements/guard"
import { parseAgreementRecord } from "../agreements/record"
import { AGREEMENTS_PATH, DEFAULT_AGREEMENTS_POLICY, type AgreementExtractionRecord } from "../agreements/types"
import { GitMemoryRepo } from "../git"
import { parseMemoryFile } from "../memfs"
import { renderAgreementsTarget } from "./agreements-target"
import { applyFactsBatch, validateFactsRecovery } from "./extraction"
import type { FactsApplyRecovery } from "./mutation-plan"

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

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "agreement-replay-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "system"))
  const path = join(root, AGREEMENTS_PATH)
  const apply = async (records: readonly AgreementExtractionRecord[]) => {
    const target = await renderAgreementsTarget(root, records, DEFAULT_AGREEMENTS_POLICY)
    if (target.content !== undefined) await writeFile(path, target.content)
    return agreementItemsOf(await readFile(path, "utf8"))
  }
  return { root, path, apply }
}

test("one source event counts once within and across persisted extractions", async () => {
  const { apply, path } = await fixture()
  expect((await apply([record("initial"), record("initial")]))[0]?.n).toBe(0)
  expect((await apply([correction("turn-1"), correction("turn-1")]))[0]?.n).toBe(1)
  const before = await readFile(path, "utf8")
  expect((await apply([correction("turn-1")]))[0]?.n).toBe(1)
  expect((await apply([{ ...correction("turn-1"), date: "2026-10-02" }]))[0]?.n).toBe(1)
  expect(await readFile(path, "utf8")).toBe(before)
})

test("distinct complaints on one date and equal message ids in separate sessions each count", async () => {
  const { apply } = await fixture()
  expect((await apply([record("initial"), record("reminder")]))[0]?.n).toBe(0)
  expect((await apply([correction("turn-1"), correction("turn-2")]))[0]).toMatchObject({ n: 2, status: "active" })
  expect((await apply([correction("turn-1", "session-b")]))[0]).toMatchObject({ n: 3, status: "needs-human" })
})

test("legacy identityless corrections count at most once per agreement and date", async () => {
  const { source: _source, ...legacy } = record("unused")
  const { apply } = await fixture()
  expect((await apply([legacy]))[0]?.n).toBe(0)
  const breach = { action: "reaffirm", id: agreementId(TEXT), date: "2026-10-02" } as const
  expect((await apply([breach, breach]))[0]?.n).toBe(1)
  expect((await apply([breach]))[0]?.n).toBe(1)
  expect((await apply([{ ...breach, date: "2026-10-03" }]))[0]?.n).toBe(2)
})

test("a legacy last-date seed survives a modern correction before pending legacy replay", async () => {
  const { apply, path } = await fixture()
  const id = agreementId(TEXT)
  await writeFile(
    path,
    renderAgreementsFile(undefined, [
      {
        id,
        scope: "global",
        by: "agent",
        text: TEXT,
        n: 1,
        since: DATE,
        last: DATE,
        status: "active",
      },
    ]),
  )

  expect((await apply([record("reminder")]))[0]?.n).toBe(1)
  expect((await apply([{ ...correction("modern"), date: "2026-10-02" }]))[0]?.n).toBe(2)
  expect((await apply([{ action: "reaffirm", id, date: DATE }]))[0]?.n).toBe(2)
})

test("modern events add one source receipt each without later date seeds from acknowledgements", async () => {
  const { apply, path } = await fixture()
  await apply([record("turn-1")])
  expect(parseAgreementsLedger(parseMemoryFile(await readFile(path, "utf8")).body).receipts).toHaveLength(1)
  const items = await apply([{ ...record("turn-2"), date: "2026-10-02" }])
  const id = items[0]?.id
  if (id === undefined) throw new Error("missing agreement")
  const acknowledged = ackAgreement(items, id)
  if (acknowledged === undefined) throw new Error("ack failed")
  await writeFile(path, renderAgreementsFile(await readFile(path, "utf8"), acknowledged))
  expect(parseAgreementsLedger(parseMemoryFile(await readFile(path, "utf8")).body).receipts).toHaveLength(2)
})

test("a reworded new record adds two source keys rather than four source and date keys", async () => {
  const { apply, path } = await fixture()
  const initial = await apply([record("turn-1")])
  const id = initial[0]?.id
  if (id === undefined) throw new Error("missing agreement")
  const text = "Run every relevant test before reporting completion"
  await apply([
    { action: "reaffirm", id, text, date: "2026-10-02", source: { sessionId: "session-a", messageId: "turn-2" } },
  ])
  await apply([{ ...record("turn-3"), text, date: "2026-10-03" }])
  expect(parseAgreementsLedger(parseMemoryFile(await readFile(path, "utf8")).body).receipts).toHaveLength(4)
})

test("an unsourced date does not alias a modern event after migration", async () => {
  const { apply } = await fixture()
  expect((await apply([record("initial")]))[0]?.n).toBe(0)
  const modern = correction("turn-1")
  expect((await apply([modern]))[0]?.n).toBe(1)
  const { source: _source, ...legacy } = modern
  expect((await apply([legacy]))[0]?.n).toBe(2)
  expect((await apply([legacy]))[0]?.n).toBe(2)
})

test("acknowledge and drop retain history without suppressing a distinct future turn", async () => {
  const { apply, path } = await fixture()
  const items = await apply([record("turn-1"), correction("complaint")])
  expect(items[0]?.n).toBe(1)
  const id = items[0]?.id
  if (id === undefined) throw new Error("missing agreement")
  const acknowledged = ackAgreement(items, id)
  if (acknowledged === undefined) throw new Error("ack failed")
  await writeFile(path, renderAgreementsFile(await readFile(path, "utf8"), acknowledged))
  expect((await apply([record("turn-1"), correction("complaint")]))[0]?.n).toBe(0)
  const dropped = dropAgreement(acknowledged, id)
  if (dropped === undefined) throw new Error("drop failed")
  await writeFile(path, renderAgreementsFile(await readFile(path, "utf8"), dropped))
  expect(await apply([record("turn-1")])).toEqual([])
  expect((await apply([record("turn-2")]))[0]?.n).toBe(0)
  expect((await apply([correction("next")]))[0]?.n).toBe(1)
})

test("source identity survives the extraction parser", () => {
  expect(parseAgreementRecord(record("turn-1"), 0)).toEqual(record("turn-1"))
})

test("a receipt-only dropped ledger cannot be deleted or edited through memory tools", async () => {
  const { apply, path } = await fixture()
  await apply([record("turn-1")])
  const dropped = renderAgreementsFile(await readFile(path, "utf8"), [])
  expect(describeAgreementsToolViolation(dropped, undefined)).toBeDefined()
  expect(describeAgreementsToolViolation(dropped, "---\ndescription: Agreements\n---\n")).toBeDefined()
  const forged = `<!-- agreement-event: ${"a".repeat(64)} -->`
  expect(describeAgreementsToolViolation(dropped, `${dropped}${forged}\n`)).toBeDefined()
  expect(
    describeAgreementsToolViolation(dropped, dropped.replace(/<!-- agreement-event: [0-9a-f]{64} -->/, forged)),
  ).toBeDefined()
  expect(describeAgreementsToolViolation(undefined, `---\ndescription: Agreements\n---\n${forged}\n`)).toBeDefined()
  expect(describeAgreementsToolViolation(dropped, dropped)).toBeUndefined()
})

test("cap eviction retains the source receipt without recreating the evicted agreement", async () => {
  const { root, path, apply } = await fixture()
  await apply([record("turn-1")])
  const next = { ...record("turn-2"), text: "Keep the fixture isolated" }
  const evicted = await renderAgreementsTarget(root, [next], { ...DEFAULT_AGREEMENTS_POLICY, maxItems: 1 })
  if (evicted.content === undefined) throw new Error("expected eviction")
  await writeFile(path, evicted.content)
  const replayed = await renderAgreementsTarget(root, [record("turn-1")], { ...DEFAULT_AGREEMENTS_POLICY, maxItems: 1 })
  expect(replayed.content).toBeUndefined()
  const items = agreementItemsOf(await readFile(path, "utf8"))
  expect(items.find((item) => item.text === TEXT)?.status).toBe("retired")
  expect(knownAgreementsOf(items).map((item) => item.text)).toEqual([next.text])
  expect(renderAgreementsSection(parseMemoryFile(evicted.content).body)).not.toContain(TEXT)
  const retired = items.find((item) => item.text === TEXT)
  if (!retired?.at) throw new Error("missing retirement stamp")
  // given a later declaration in the transcript
  const sentAt = new Date(Date.parse(retired.at) + 1).toISOString()
  // when
  const fresh = await renderAgreementsTarget(root, [record("turn-3")], DEFAULT_AGREEMENTS_POLICY, () => sentAt)
  // then
  const restored = agreementItemsOf(fresh.content)
  expect(restored.filter((item) => item.text === TEXT)).toEqual([expect.objectContaining({ status: "active", n: 0 })])
})

test("a new record matched by reworded text remains deduplicated after drop", async () => {
  const { apply, path } = await fixture()
  const initial = await apply([record("turn-1")])
  const id = initial[0]?.id
  if (id === undefined) throw new Error("missing agreement")
  const text = "Run every relevant test before reporting completion"
  await apply([{ action: "reaffirm", id, text, date: DATE, source: { sessionId: "session-a", messageId: "turn-2" } }])
  const replay = { ...record("turn-3"), text }
  expect((await apply([replay]))[0]?.n).toBe(1)
  await writeFile(path, renderAgreementsFile(await readFile(path, "utf8"), []))
  expect(await apply([replay])).toEqual([])
})

test("a replay alias learned before cap eviction is retained within the same batch", async () => {
  const { root, path, apply } = await fixture()
  const other = { ...record("other"), text: "Keep the fixture isolated", date: "2026-10-02" }
  const items = await apply([record("turn-1"), other])
  const text = "Run every relevant test before reporting completion"
  await writeFile(
    path,
    renderAgreementsFile(
      await readFile(path, "utf8"),
      items.map((item) => (item.text === TEXT ? { ...item, text } : item)),
    ),
  )
  const replay = { ...record("turn-1"), text }
  const fresh = { ...record("fresh"), text: "Preserve fixture output", date: "2026-10-03" }
  const target = await renderAgreementsTarget(root, [replay, fresh, replay], {
    ...DEFAULT_AGREEMENTS_POLICY,
    maxItems: 2,
  })
  expect(
    agreementItemsOf(target.content)
      .filter((item) => item.status !== "retired")
      .map((item) => item.text)
      .sort(),
  ).toEqual([other.text, fresh.text].sort())
})

test("independent committed batches replay one event without a second increment", async () => {
  const { root } = await fixture()
  const repo = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: "---\ndescription: Fixture\n---\n" }] })
  const initial = { batchId: randomUUID(), records: [], agreements: [record("initial")] }
  // given the shared planner's first agreement transaction
  let published: FactsApplyRecovery | undefined
  const result = await applyFactsBatch(repo, initial, AUTHOR, {
    publishRecovery: async (recovery) => {
      published = recovery
    },
  })
  // when the stored envelope is loaded again
  const decode = (fields: object): FactsApplyRecovery => JSON.parse(JSON.stringify({ ...published, ...fields }))
  // then both versions are present and an unsupported combination is rejected
  expect(published).toMatchObject({ agreementEventVersion: 1, agreementLedgerVersion: 2 })
  validateFactsRecovery(decode({}), initial)
  expect(() => validateFactsRecovery(decode({ agreementLedgerVersion: 3 }), initial)).toThrow(TypeError)
  expect(() => validateFactsRecovery(decode({ agreementEventVersion: undefined }), initial)).toThrow(TypeError)
  expect(result.outcome).toBe("committed")
  expect(agreementItemsOf(await readFile(join(root, AGREEMENTS_PATH), "utf8"))[0]?.n).toBe(0)
  const batch = () => ({ batchId: randomUUID(), records: [], agreements: [correction("turn-1")] })
  expect((await applyFactsBatch(repo, batch(), AUTHOR)).outcome).toBe("committed")
  const head = await repo.head()
  expect((await applyFactsBatch(repo, batch(), AUTHOR)).outcome).toBe("no_facts")
  expect(await repo.head()).toBe(head)
  expect(agreementItemsOf(await readFile(join(root, AGREEMENTS_PATH), "utf8"))[0]?.n).toBe(1)
  expect((await repo.status()).trim()).toBe("")
}, 30_000)

function learnRule(index: number) {
  return { ...record(`learn-${index}`), text: `Check release gate ${index}`, date: "2026-10-03" }
}

test("#given one committed complaint #when a 129th rule arrives #then the oldest untouched rule makes room", async () => {
  // given
  const { root, path } = await fixture()
  const repo = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: "---\ndescription: Fixture\n---\n" }] })
  const commit = async (agreements: AgreementExtractionRecord[]) => {
    const result = await applyFactsBatch(repo, { batchId: randomUUID(), records: [], agreements }, AUTHOR)
    expect(result.outcome).toBe("committed")
    return agreementItemsOf(await readFile(path, "utf8"))
  }
  const text = "Always ask before merging"
  const id = agreementId(text)
  expect(await commit([{ ...record("learn"), text }])).toMatchObject([{ id, n: 0 }])
  expect(await commit([{ ...correction("complaint"), id, date: "2026-10-02" }])).toMatchObject([{ id, n: 1 }])
  const oldest = learnRule(1)
  const others = Array.from({ length: 126 }, (_, i) => ({ ...learnRule(i + 2), date: "2026-10-04" }))
  expect(await commit([oldest, ...others])).toHaveLength(128)

  // when
  const incoming = { ...learnRule(128), date: "2026-10-05" }
  const items = await commit([incoming])

  // then
  expect(items.find((item) => item.id === id)).toMatchObject({ text, n: 1, status: "active" })
  expect(items.find((item) => item.text === oldest.text)).toMatchObject({ status: "retired", n: 0, cap: "evicted" })
  expect(
    items
      .filter((item) => item.status !== "retired")
      .map((item) => item.text)
      .sort(),
  ).toEqual([text, ...others.map((rule) => rule.text), incoming.text].sort())
  expect((await repo.log())[0]?.trailers["Omo-Agreement-Evicted"]).toBe(agreementId(oldest.text))
})

test("#given 128 legacy rules at one #when a new rule arrives #then it is refused without replacing a rule", async () => {
  // given
  const { root, path } = await fixture()
  const repo = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  const rules = Array.from({ length: 128 }, (_, i) => learnRule(i))
  const ledger = renderAgreementsFile(
    undefined,
    rules.map(({ text, date }) => ({
      id: agreementId(text),
      scope: "global",
      by: "agent",
      text,
      n: 1,
      since: date,
      last: date,
      status: "active",
    })),
    rules.map((rule) => agreementEventKey(agreementId(rule.text), rule)),
  )
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: ledger }] })
  const head = await repo.head()

  // when
  const incoming = { ...learnRule(128), date: "2026-10-05" }
  const result = await applyFactsBatch(repo, { batchId: randomUUID(), records: [], agreements: [incoming] }, AUTHOR)

  // then
  expect(result).toEqual({ outcome: "no_facts", affectedPaths: [] })
  expect(await repo.head()).toBe(head)
  expect(await readFile(path, "utf8")).toBe(ledger)
  expect((await renderAgreementsTarget(root, [incoming], DEFAULT_AGREEMENTS_POLICY)).events).toEqual([
    {
      kind: "refused",
      date: incoming.date,
      text: incoming.text,
      eventKey: agreementEventKey(agreementId(incoming.text), incoming),
    },
  ])
})

test("#given counted, flagged or human rules #when automation changes retirement #then it cannot retire or revive them", () => {
  for (const fields of ["by: agent; n: 1", "by: human; n: 0", "by: agent; n: 0; status: needs-human"]) {
    const original = "---\ndescription: Agreements\n---\n\n- [global] Test rule <!-- " + fields + " -->\n"
    const retired = original.replace(/(; status: needs-human)? -->/, "; status: retired -->")
    expect(describeAgreementsToolViolation(original, retired)).toBeDefined()
    expect(describeAgreementsToolViolation(retired, original)).toBeDefined()
    expect(describeAgreementsToolViolation(retired, undefined)).toBeDefined()
    expect(describeAgreementsToolViolation(retired, retired)).toBeUndefined()
  }
})

test("#given a pending proposal #when replayed or at capacity #then only a person can retire the proposed rule", async () => {
  const { apply, path, root } = await fixture()
  const [rule] = await apply([record("first")])
  if (!rule) throw new Error("missing rule")
  const proposal = {
    action: "propose-retire",
    id: rule.id,
    date: DATE,
    source: record("second").source,
    reason: "Migration complete",
  } as const
  const proposed = await apply([proposal])
  expect(proposed).toEqual([{ ...rule, proposal: proposal.reason, proposalAt: expect.any(String) }])
  const raw = await readFile(path, "utf8")
  expect(knownAgreementsOf(proposed)).toEqual(knownAgreementsOf([rule]))
  expect(describeAgreementsToolViolation(raw, raw.replace(proposal.reason, "Edited"))).toBeDefined()
  expect((await renderAgreementsTarget(root, [proposal], DEFAULT_AGREEMENTS_POLICY)).content).toBeUndefined()
  const full = await renderAgreementsTarget(root, [{ ...record("third"), text: "Another rule" }], {
    ...DEFAULT_AGREEMENTS_POLICY,
    maxItems: 1,
  })
  expect(full.events[0]?.kind).toBe("refused")
  expect(full.content).toBeUndefined()
})
