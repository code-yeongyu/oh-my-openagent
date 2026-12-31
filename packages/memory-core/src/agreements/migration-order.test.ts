import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { decideCommand } from "./decide"
import { releasedAgreementId } from "./format"
import { calculate, renderChange } from "./images"
import { changeLedger, readLedger } from "./ledger"
import { syncStores } from "./sync-stores.test-support"
import { AGREEMENTS_PATH } from "./types"

const header = "---\ndescription: Rules\n---\n"
const author = { agentId: "fixture", authorName: "Fixture" }
const structured = 'Stop [about "docs"]'
const literal = structured + "."

function released(text: string, n: number) {
  return `- [global] ${text} <!-- id: ${releasedAgreementId(text)}; by: human; n: ${n}; since: 2026-12-01; status: ${n >= 3 ? "needs-human" : "active"} -->\n`
}

test.each(["literal", "structured", "together"])(
  "released rows survive real sync and redraw, %s first",
  async (order) => {
    // given
    const { a, b, sync, write } = await syncStores()
    await write(AGREEMENTS_PATH, header)
    await a.commitWrite([AGREEMENTS_PATH], "empty", author)
    await sync()
    for (const [repo, text, n] of [
      [a, literal, 0],
      [b, structured, 5],
    ] as const) {
      await writeFile(join(repo.dir, AGREEMENTS_PATH), header + released(text, n))
      await repo.commitWrite([AGREEMENTS_PATH], "released", author)
    }
    // when
    if (order !== "together")
      await changeLedger(order === "literal" ? a : b, author, (ops) =>
        decideCommand(ops, { op: "add", scope: "global", text: "Another" }, 1),
      )
    await sync()
    for (const repo of [a, b]) {
      const view = await readLedger(repo)
      expect(view.picture).toContain(literal)
      expect(view.picture).toContain(structured + " <!--")
      await changeLedger(repo, author, (ops) => decideCommand(ops, { op: "add", scope: "global", text: "Next" }, 2))
      // then
      for (const state of [view, await readLedger(repo)]) {
        expect(state.rules.get("1c520b6155")).toMatchObject({ text: literal, n: 0 })
        expect(state.rules.get("80c7e09257")).toMatchObject({ text: structured, n: 5 })
      }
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
])("all upgrade orders retain separate counts for %s and %s", (left, right) => {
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
      expect(new Map(view.rows.map((row) => [row.text, row.n]))).toEqual(
        new Map([
          [left, 1],
          [right, 5],
        ]),
      )
    }
  }
})
