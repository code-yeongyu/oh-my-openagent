import { expect, test } from "bun:test"
import { join } from "node:path"
import { writeFile, unlink } from "../fs/resilient"
import type { GitMemoryRepo } from "../git"
import { author } from "./devices.test-support"
import { changeLedger, readLedger } from "./ledger"
import { deliverAgreementQuestions, questionReceiptPending } from "./question-delivery"
import { answerAgreementQuestion } from "./questions"
import { syncStores } from "./sync-stores.test-support"

const now = new Date(2027, 0, 1, 12).getTime()
const shipping = "aaaaaaa111"
const printing = "bbbbbbb222"
const labels = "ccccccc333"
const day = 86_400_000

test.each([
  ["different", "after", "answer"],
  ["different", "after", "drop"],
  ["different", "after", "silence"],
  ["overlapping", "after", "silence"],
  ["equal", "after", "silence"],
  ["different", "before", "silence"],
  ["overlapping", "before", "silence"],
  ["equal", "before", "silence"],
  ["split", "after", "silence"],
] as const)(
  "recover a shown batch with %s questions %s sync, then %s",
  async (kind, order, action) => {
    // given
    const { a, b, sync, third } = await syncStores()
    const local = kind === "overlapping" || kind === "split" ? [shipping, labels] : [shipping]
    const remote =
      kind === "equal" || kind === "split" ? [shipping] : kind === "overlapping" ? [printing, labels] : [printing]
    const seed = (repo: GitMemoryRepo, ids: string[]) =>
      changeLedger(repo, author, () => ({
        outcome: "ignored",
        ops: ids.map((id) => {
          const text = id === shipping ? "Shipping" : id === printing ? "Printing" : "Labels"
          return {
            op: "refuse",
            why: "no_target",
            id,
            t: now - 100,
            key: JSON.stringify([id, now - 100]),
            text,
            quote: text,
          }
        }),
      }))
    const shown: string[] = []
    const show = (repo: GitMemoryRepo, at: number) =>
      deliverAgreementQuestions(repo, undefined, {
        threshold: 3,
        korean: false,
        now: () => at,
        show(notice) {
          shown.push(notice)
          return true
        },
      })
    const batches = async (repo: GitMemoryRepo) =>
      (await readLedger(repo)).ops
        .filter((o) => o.op === "asked")
        .map(({ at, ids }) => [at, ids])
        .sort()
    await seed(a, local)
    await seed(b, remote)
    const ref = (await a.git.run(["symbolic-ref", "HEAD"])).stdout.trim()
    const lock = join(a.dir, ".git", ref + ".lock")
    await writeFile(lock, "", { flag: "wx" })
    try {
      await expect(show(a, now)).rejects.toThrow()
    } finally {
      await unlink(lock)
    }
    expect(shown[0]).toContain("Shipping")
    expect(await batches(a)).toEqual([])
    expect(questionReceiptPending(a.dir)).toBe(true)
    await show(b, now + 10)
    const expected: [number, string[]][] = [[now + 10, remote]]
    if (kind === "split") {
      const c = await third()
      await seed(c.repo, [labels])
      await show(c.repo, now + 20)
      await c.pull()
      expected.push([now + 20, [labels]])
    }
    // when
    if (order === "after") await sync()
    await deliverAgreementQuestions(a)
    await show(a, now + 30)
    await sync()
    // then
    expect(shown).toHaveLength(kind === "split" ? 3 : 2)
    if (action !== "silence") {
      const text = action === "answer" ? "Review shipping labels" : undefined
      await changeLedger(a, author, (ops) => answerAgreementQuestion(ops, shipping, text, now + 40, now + 40))
      const view = await readLedger(a)
      expect(view.refused.map((q) => q.id)).toEqual([printing])
      expect(view.rows.map((q) => q.text)).toEqual(text ? [text] : [])
    } else {
      const firstDay = shown.length
      await show(b, now + day)
      expect(shown).toHaveLength(firstDay + 1)
      expect(shown.at(-1)).toContain("Shipping")
      const count = shown.length
      await sync()
      await show(b, now + 2 * day)
      expect(shown).toHaveLength(count)
      expected.push([now + day, [...new Set([...local, ...remote])].sort()])
    }
    if (order === "before" || kind === "different" || kind === "overlapping") expected.push([now, local])
    for (const repo of [a, b]) expect(await batches(repo)).toEqual(expected.toSorted())
    expect(questionReceiptPending(a.dir)).toBe(false)
  },
  30000,
)
