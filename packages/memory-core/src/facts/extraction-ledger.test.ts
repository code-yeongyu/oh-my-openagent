import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtemp, readFile, rm } from "../fs/resilient"
import { agreementEventKey, serializeAgreementEvents } from "../agreements/events"
import { parseAgreementsLedger, serializeAgreementsLedger } from "../agreements/format"
import { parseMemoryFile, renderMemoryFile } from "../memfs"
import { agreementId } from "../agreements/format"
import { parseAgreementRecord } from "../agreements/record"
import { AGREEMENTS_PATH, DEFAULT_AGREEMENTS_POLICY, type AgreementExtractionRecord } from "../agreements/types"
import { GitMemoryRepo } from "../git"
import { renderAgreementsTarget } from "./agreements-target"
import { applyFactsBatch } from "./extraction"

function agreementItemsOf(content: string) {
  return parseAgreementsLedger(parseMemoryFile(content).body).items
}

const AUTHOR = { agentId: "fixture", authorName: "Fixture" }
const cap = { ...DEFAULT_AGREEMENTS_POLICY, maxItems: 64 }

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "agreement-limit-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return { root, path: join(root, AGREEMENTS_PATH) }
}

function timed(messageId: string, date = "2026-10-03") {
  return {
    action: "new" as const,
    applies: "global" as const,
    date,
    source: { sessionId: "s", messageId, sentAt: date + "T12:00:00Z" },
  }
}

function learnRule(index: number) {
  return { ...timed(`learn-${index}`), text: `Check release gate ${index}`, date: "2026-10-03" }
}

test("#given one committed complaint #when a 65th rule arrives #then the oldest untouched rule makes room", async () => {
  // given
  const { root, path } = await fixture()
  const repo = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: "---\ndescription: Fixture\n---\n" }] })
  const commit = async (agreements: AgreementExtractionRecord[]) => {
    const result = await applyFactsBatch(repo, { batchId: randomUUID(), records: [], agreements }, AUTHOR, {
      agreements: cap,
    })
    expect(result.outcome).toBe("committed")
    return agreementItemsOf(await readFile(path, "utf8"))
  }
  const text = "Always ask before merging"
  const [learned] = await commit([{ ...timed("learn"), text }])
  if (!learned) throw new Error("missing new rule")
  const { id } = learned
  expect(learned).toMatchObject({ text, n: 0 })
  expect(
    await commit([{ action: "reaffirm", id, source: timed("complaint").source, date: "2026-10-02" }]),
  ).toMatchObject([{ id, n: 1 }])
  const oldest = learnRule(1)
  const others = Array.from({ length: 62 }, (_, i) => ({
    ...learnRule(i + 2),
    date: "2026-10-04",
    source: timed(String(i), "2026-10-04").source,
  }))
  const full = await commit([oldest, ...others])
  expect(full).toHaveLength(64)
  const victim = full.find((item) => item.text === oldest.text)
  if (!victim) throw new Error("missing oldest rule")

  // when
  const incoming = { ...learnRule(64), date: "2026-10-05" }
  const items = await commit([incoming])

  // then
  expect(items.find((item) => item.id === id)).toMatchObject({ text, n: 1, status: "active" })
  expect(items.map((item) => item.text).sort()).toEqual(
    [text, ...others.map((rule) => rule.text), incoming.text].sort(),
  )
  expect((await repo.log())[0]?.trailers["Omo-Agreement-Evicted"]).toBe(victim.id)
})

test("#given 64 legacy rules at one #when a new rule arrives #then it is refused without replacing a rule", async () => {
  // given
  const { root, path } = await fixture()
  const repo = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  const rules = Array.from({ length: 64 }, (_, i) => learnRule(i))
  const ledger = renderMemoryFile(
    { description: "Agreements" },
    serializeAgreementsLedger(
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
      serializeAgreementEvents(rules.map((rule) => agreementEventKey(agreementId(rule.text), rule))),
    ),
  )
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: ledger }] })
  const head = await repo.head()

  // when
  const incoming = { ...learnRule(64), date: "2026-10-05" }
  const result = await applyFactsBatch(repo, { batchId: randomUUID(), records: [], agreements: [incoming] }, AUTHOR, {
    agreements: cap,
  })

  // then
  expect(result.outcome).toBe("committed")
  expect(await repo.head()).not.toBe(head)
  expect(agreementItemsOf(await readFile(path, "utf8"))).toEqual(
    agreementItemsOf(ledger).map((row) => ({ ...row, literal: true, log: "l" })),
  )
  expect(await repo.show("HEAD", "agreements.ops")).toContain('"op":"refuse"')
  expect(renderAgreementsTarget({ picture: ledger, log: undefined }, [incoming], cap).events).toEqual([
    {
      kind: "refused",
      date: incoming.date,
      text: incoming.text,
      eventKey: agreementEventKey(agreementId(incoming.text), incoming),
    },
  ])
})

test("3.2 and 3.8 facts preview and apply use the sent time and agree on both files", async () => {
  // given
  const { root } = await fixture()
  const repo = new GitMemoryRepo({ dir: root, agentId: AUTHOR.agentId })
  await repo.init()
  const item = learnRule(8)
  const record = parseAgreementRecord(item, 0)
  const empty = { picture: undefined, log: undefined }
  const withoutTime = { ...item, source: { sessionId: "s", messageId: "missing" } }
  // when
  const preview = renderAgreementsTarget(empty, [record], cap)
  const ignored = await applyFactsBatch(repo, { batchId: randomUUID(), records: [], agreements: [withoutTime] }, AUTHOR)
  const result = await applyFactsBatch(repo, { batchId: randomUUID(), records: [], agreements: [record] }, AUTHOR, {
    agreements: cap,
  })
  // then
  expect(ignored.outcome).toBe("no_facts")
  if (!preview.images) throw new Error("missing preview")
  expect(result.outcome).toBe("committed")
  expect(await repo.show("HEAD", "agreements.ops")).toBe(preview.images.log)
  expect(await repo.show("HEAD", AGREEMENTS_PATH)).toBe(preview.images.picture)
  expect(preview.images.log).toContain(String(Date.parse(item.source.sentAt)))
})
