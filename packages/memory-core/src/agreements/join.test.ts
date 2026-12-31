import { expect, onTestFinished, test } from "bun:test"

import { GIT_TEST_TIMEOUT, makeDevice } from "../sync/engine/engine-harness.test-support"
import { FakeSyncServer } from "../sync/engine/fake-server.test-support"
import { parseAgreementsLedger, serializeAgreementsLedger } from "./format"
import { describeAgreementsToolViolation } from "./guard"
import { agreementItemsOf, renderAgreementsFile } from "./ledger-file"
import { ackAgreement, applyAgreementRecords, restoreAgreement } from "./mutate"
import { AGREEMENTS_PATH, DEFAULT_AGREEMENTS_POLICY } from "./types"

const id = "1234567890"
const base = `- [project] Check files <!-- id: ${id}; by: agent; n: 0; since: 2026-01-01; status: active -->`
const eviction = base.replace("active", "retired; cap: evicted; at: 2026-03-05T00:00:00Z")
const correction = `- [project] Check every file <!-- id: ${id}; by: agent; n: 4; last: 2026-03-04; status: needs-human -->`
const promotion = `- [global] Check files <!-- id: ${id}; by: human; n: 0; since: 2026-03-01; status: active -->`
const manual = base.replace("active", "retired; at: 2026-03-02T00:00:00Z")

function* permutations(rows: string[]): Generator<string[]> {
  if (!rows.length) yield []
  for (const [i, row] of rows.entries()) {
    for (const rest of permutations(rows.filter((_, j) => j !== i))) yield [row, ...rest]
  }
}

function* groupings(rows: string[]): Generator<string> {
  if (rows.length === 1) yield rows.join("")
  for (let i = 1; i < rows.length; i++) {
    for (const left of groupings(rows.slice(0, i))) {
      for (const right of groupings(rows.slice(i))) {
        const parsed = parseAgreementsLedger(left + "\n" + right)
        expect(parsed.diagnostics).toEqual([])
        expect(parsed.unparsed).toEqual([])
        yield serializeAgreementsLedger(parsed.items)
      }
    }
  }
}

test("joining concurrent changes converges across all orders, groupings and repeated copies", () => {
  // given a manual retirement that beats a later correction and an earlier promotion
  const rows = [manual, correction, promotion, eviction, manual]
  // when devices persist intermediate results before syncing again
  const results = new Set<string>()
  for (const order of permutations(rows)) for (const body of groupings(order)) results.add(body)
  // then history is independent of the winner
  expect(results.size).toBe(1)
  expect(parseAgreementsLedger([...results].join("")).items).toEqual([
    {
      id,
      by: "agent",
      scope: "project",
      text: "Check files",
      status: "retired",
      n: 4,
      since: "2026-01-01",
      last: "2026-03-04",
      at: "2026-03-02T00:00:00Z",
    },
  ])
})

test("equal stamps favor live then the lexically larger serialized rule", () => {
  // given
  const live = promotion.replace("2026-03-01", "2026-03-02")
  const other = live.replace("Check files", "Verify files")
  // when
  const results = [...permutations([manual, live, other])].flatMap((rows) => [...groupings(rows)])
  // then
  expect(new Set(results).size).toBe(1)
  expect(parseAgreementsLedger(results[0]!).items).toMatchObject([{ status: "active", text: "Verify files" }])
})

test(
  "two real stores keep a promotion, a correction and a restorable double retirement after sync",
  async () => {
    // given
    const server = new FakeSyncServer()
    const a = await makeDevice(server, "a", undefined, { realStore: true })
    onTestFinished(() => a.dispose())
    const b = await makeDevice(server, "b", undefined, { realStore: true })
    onTestFinished(() => b.dispose())
    const second = (row: string) => row.replace(id, "2222222222").replace("files", "messages")
    const third = (row: string) => row.replace(id, "3333333333").replace("files", "artifacts")
    const ackId = "4444444444"
    const dropped = (row: string) => row.replace(id, "5555555555")
    const proposed = (row: string) => row.replace(id, "6666666666")
    const ledger = (...rows: string[]) =>
      ["---", "description: Agreements", "---", "", ...rows, base.replace(id, ackId).replace("n: 0", "n: 1"), ""].join(
        "\n",
      )
    await a.write(AGREEMENTS_PATH, ledger(base, second(base), third(base), dropped(base), proposed(base)))
    await a.engine.runCycle()
    await b.engine.runCycle()
    // when
    await a.write(
      AGREEMENTS_PATH,
      ledger(
        eviction,
        second(eviction),
        third(manual),
        "<!-- agreement-dropped: 5555555555 2026-03-02T01:00:00Z -->",
        proposed(eviction),
      ),
    )
    await b.write(
      AGREEMENTS_PATH,
      ledger(
        promotion,
        second(correction),
        third(manual.replace("02T", "03T")),
        dropped(correction),
        proposed(base),
        "<!-- agreement-retirement: 6666666666 2026-03-04T00:00:00Z Review -->",
      ),
    )
    await a.engine.runCycle()
    await b.engine.runCycle()
    await a.engine.runCycle()
    // then
    const content = await a.read(AGREEMENTS_PATH)
    expect(content).toBe(await b.read(AGREEMENTS_PATH))
    if (!content) throw new Error("missing synced ledger")
    expect(content.match(/id: 3333333333/g)).toHaveLength(2)
    const acknowledged = ackAgreement(agreementItemsOf(content), ackId)
    if (!acknowledged) throw new Error("missing ack target")
    const saved = renderAgreementsFile(content, acknowledged)
    expect(agreementItemsOf(saved)).toContainEqual(
      expect.objectContaining({ id, scope: "global", by: "human", status: "active" }),
    )
    expect(agreementItemsOf(saved)).toContainEqual(
      expect.objectContaining({
        id: "2222222222",
        text: "Check every file",
        status: "needs-human",
        n: 4,
        last: "2026-03-04",
      }),
    )
    expect(agreementItemsOf(saved).some((item) => item.id === "5555555555")).toBe(false)
    expect(agreementItemsOf(saved).find((item) => item.id === "6666666666")).toMatchObject({
      status: "active",
      proposal: "Review",
    })
    const restored = restoreAgreement(agreementItemsOf(saved), "3333333333")
    if (!restored) throw new Error("missing retired target")
    const final = renderAgreementsFile(saved, restored)
    expect(final.match(/id: 3333333333/g)).toHaveLength(1)
    expect(agreementItemsOf(final).find((item) => item.id === "3333333333")?.status).toBe("active")
  },
  GIT_TEST_TIMEOUT,
)

test("raw tools cannot persist duplicate rows and the ledger writer coalesces them", () => {
  // given
  const live = parseAgreementsLedger(promotion).items
  const retired = parseAgreementsLedger(eviction).items
  const before = renderAgreementsFile(undefined, live)
  // when
  const saved = renderAgreementsFile(before, [...live, ...retired])
  // then
  expect(saved.match(/^- /gm)).toHaveLength(1)
  expect(agreementItemsOf(saved)).toMatchObject([{ by: "human", status: "active" }])
  expect(describeAgreementsToolViolation(before, before + eviction + "\n")).toBeDefined()
})

test.each(["retire", "scope"])("an offline breach cannot undo a human %s decision", (change) => {
  // given
  const original = parseAgreementsLedger(promotion).items[0]!
  const decision = {
    ...original,
    at: "2026-03-03T01:00:00Z",
    ...(change === "scope" ? { scope: "project" as const } : { status: "retired" as const }),
  }
  const report = { action: "reaffirm" as const, id, date: "2026-03-06" }
  // when
  const offline = applyAgreementRecords([original], [report], DEFAULT_AGREEMENTS_POLICY).items[0]!
  const joined = parseAgreementsLedger(serializeAgreementsLedger([decision, offline]))
  // then
  expect(joined.items).toMatchObject([{ ...decision, n: 1, last: report.date }])
  expect(offline.at).toBeUndefined()
  const legacy = promotion.replace("n: 0", "n: 1; last: 2026-03-06")
  expect(parseAgreementsLedger(legacy + "\n" + serializeAgreementsLedger([decision])).items).toEqual(joined.items)
})

test("decision ties ignore counters while a concurrent acknowledgement keeps the larger count", () => {
  // given
  const stamp = "2026-03-01T10:00:00Z"
  const counted = promotion.replace("n: 0", "n: 4; at: " + stamp).replace("active", "needs-human")
  const acked = ackAgreement(parseAgreementsLedger(counted).items, id, Date.parse(stamp) + 1000)!
  // when
  const joined = parseAgreementsLedger(counted + "\n" + serializeAgreementsLedger(acked))
  // then
  expect(parseAgreementsLedger(counted, undefined, 5).items[0]?.status).toBe("active")
  expect(parseAgreementsLedger(counted + "\n" + counted, undefined, 5).items[0]?.status).toBe("active")
  expect(joined.items).toMatchObject([{ at: stamp, ack: "2026-03-01T10:00:01.000Z", status: "needs-human", n: 4 }])
})

test("a concurrent proposal keeps a cap victim live until the person retires it", () => {
  // given
  const proposal = `<!-- agreement-retirement: ${id} 2026-03-04T00:00:00Z Review migration -->`
  // when
  const joined = parseAgreementsLedger(eviction + "\n" + proposal)
  const saved = serializeAgreementsLedger(joined.items)
  // then
  expect(joined.items).toMatchObject([{ status: "active", proposal: "Review migration" }])
  expect(joined.items[0]?.cap).toBeUndefined()
  expect(saved).toContain(proposal)
  expect(parseAgreementsLedger(saved + "\n" + manual).items[0]?.proposal).toBeUndefined()
})
