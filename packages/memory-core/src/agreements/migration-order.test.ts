import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { explainAgreement } from "./explain"
import { sourceEventKey } from "./events"
import { decideCommand, decideMessage } from "./decide"
import { releasedAgreementId } from "./format"
import { calculate, renderChange } from "./images"
import { changeLedger, readLedger } from "./ledger"
import { syncStores } from "./sync-stores.test-support"
import { AGREEMENTS_PATH } from "./types"

const header = "---\ndescription: Rules\n---\n"
const author = { agentId: "fixture", authorName: "Fixture" }
const structured = 'Stop [about "docs"]'
const literal = structured + "."
const source = { messageId: "m", sessionId: "s" }
const id = "1c520b6155"

function released(text: string, n: number) {
  return `- [global] ${text} <!-- id: ${releasedAgreementId(text)}; by: human; n: ${n}; since: 2026-12-01; status: ${n >= 3 ? "needs-human" : "active"} -->\n`
}

test.each(["literal", "structured", "together", "punctuation"])(
  "released rows survive real sync and redraw, %s first",
  async (order) => {
    // given
    const { a, b, sync, write } = await syncStores()
    await write(AGREEMENTS_PATH, header)
    await a.commitWrite([AGREEMENTS_PATH], "empty", author)
    await sync()
    for (const [repo, text, n] of [
      [a, order === "punctuation" ? 'Stop [about "docs!"]' : literal, 0],
      [b, structured, 1],
    ] as const) {
      await writeFile(
        join(repo.dir, AGREEMENTS_PATH),
        header + released(text, n) + (n ? `<!-- agreement-event: ${sourceEventKey(id, source)} -->\n` : ""),
      )
      await repo.commitWrite([AGREEMENTS_PATH], "released", author)
    }
    // when
    if (order !== "together")
      await changeLedger(order === "structured" ? b : a, author, (ops) =>
        decideCommand(ops, { op: "add", scope: "global", text: "Another" }, 1),
      )
    await sync()
    await changeLedger(a, author, (ops) =>
      decideMessage(ops, { op: "breach", id, source, sentAt: Date.parse("2026-12-02") }, { limit: 128, threshold: 3 }),
    )
    await changeLedger(a, author, (ops) => decideCommand(ops, { op: "add", scope: "global", text: "Next" }, 2))
    await sync()
    // then
    for (const repo of [a, b]) {
      const view = await readLedger(repo)
      expect(view.rows.filter((row) => row.text.startsWith("Stop"))).toMatchObject([{ id, n: 1, text: structured }])
      expect(explainAgreement(view, id, source).sourceMatch).toBe(true)
    }
  },
)

test.each([
  [literal, structured],
  [structured, 'Stop [about "docs!"]'],
  ['Stop [except "docs"].', 'Stop [except "docs"]'],
  ['Stop [except "docs"]', 'Stop [except "docs!"]'],
  ["Stop [until 2099-01-02].", "Stop [until 2099-01-02]"],
  ["Stop [until 2099-01-02]", "Stop [until 2099-01-03]"],
])("all upgrade orders follow released ids for %s and %s", (left, right) => {
  // given
  const rows = [released(left, 1), released(right, 5)]
  for (const pair of [rows, [...rows].reverse()]) {
    for (const split of [0, 1, 2]) {
      const initial = { picture: header + pair.slice(0, split).join(""), log: undefined }
      // when
      const first = renderChange(initial, { ops: [] })
      const merged = { ...first, picture: first.picture + pair.slice(split).join("") }
      const view = calculate(renderChange(merged, { ops: [] }), 3)
      // then
      expect(new Map(view.rows.map((row) => [row.id, row.n]))).toEqual(
        new Map([
          [releasedAgreementId(left), 1],
          [releasedAgreementId(right), 5],
        ]),
      )
    }
  }
})

test("a released reaffirmation of a marked literal keeps its id after redraw", async () => {
  // given
  const { a, b, sync, write } = await syncStores()
  const initial = released("Ask", 1).replace("human", "agent")
  await write(AGREEMENTS_PATH, header + initial)
  await a.commitWrite([AGREEMENTS_PATH], "released", author)
  await sync()
  await changeLedger(a, author, (ops) => decideCommand(ops, { op: "add", text: "Another", scope: "global" }, 1))
  await sync()
  const base = await b.show("HEAD", AGREEMENTS_PATH)
  const update = base
    .replaceAll(/; log: [ls]/g, "")
    .replace("Ask", 'Confirm [about "docs"]')
    .replace("by: agent; n: 1", "by: agent; n: 2")
  // when
  await writeFile(join(b.dir, AGREEMENTS_PATH), update)
  await b.commitWrite([AGREEMENTS_PATH], "reaffirm", author)
  await sync()
  await changeLedger(a, author, (ops) => decideCommand(ops, { op: "add", text: "Next", scope: "global" }, 2))
  await sync()
  // then
  for (const repo of [a, b]) {
    const view = await readLedger(repo)
    expect(view.rows.filter((row) => row.by === "agent")).toMatchObject([
      { id: releasedAgreementId("Ask"), text: 'Confirm [about "docs"]', n: 2 },
    ])
  }
})

test("the latest released wording and the highest count can come from different rows", () => {
  // given
  const first = released("Verify", 5).replace("status:", "last: 2026-12-02; status:")
  const last = first.replace("Verify", "Confirm [until 2020-01-01]").replace("12-02", "12-03").replace("n: 5", "n: 1")
  for (const [left, right] of [
    [first, last],
    [last, first],
  ] as const) {
    // when
    const initial = renderChange({ picture: header + left, log: undefined }, { ops: [] })
    const merged = renderChange({ ...initial, picture: initial.picture + right }, { ops: [] })
    // then
    expect(calculate(merged, 3).rows).toMatchObject([
      { id: releasedAgreementId("Verify"), text: "Confirm [until 2020-01-01]", n: 5 },
    ])
  }
})
