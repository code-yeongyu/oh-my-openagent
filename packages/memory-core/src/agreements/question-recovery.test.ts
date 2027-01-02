import { expect, test } from "bun:test"
import { join } from "node:path"
import { writeFile, unlink } from "../fs/resilient"
import type { GitMemoryRepo } from "../git"
import { author } from "./devices.test-support"
import { changeLedger, readLedger } from "./ledger"
import { deliverAgreementQuestions, questionReceiptPending } from "./question-delivery"
import { answerAgreementQuestion } from "./questions"
import { AGREEMENTS_LOG_PATH } from "./types"
import { syncStores } from "./sync-stores.test-support"

const midnight = new Date(2027, 0, 2).getTime()
const minute = 60_000
const twentyHours = 20 * 3_600_000
const shipping = "aaaaaaa111"
const printing = "bbbbbbb222"
const labels = "ccccccc333"
const day = 86_400_000

test.each([
  ["different", "after", "answer", "distinct"],
  ["different", "after", "drop", "distinct"],
  ["different", "after", "silence", "distinct"],
  ["overlapping", "after", "silence", "distinct"],
  ["equal", "after", "silence", "distinct"],
  ["different", "before", "silence", "distinct"],
  ["overlapping", "before", "silence", "distinct"],
  ["equal", "before", "silence", "distinct"],
  ["split", "after", "silence", "distinct"],
  ["equal", "after", "silence", "earlier"],
  ["split", "after", "silence", "earlier"],
  ["equal", "after", "silence", "same"],
  ["split", "after", "silence", "same"],
  ["equal", "after", "answer", "later"],
  ["equal", "after", "drop", "later"],
  ["equal", "after", "answer", "untimed"],
  ["equal", "after", "drop", "untimed"],
] as const)(
  "recover a shown batch with %s questions %s sync, then %s (%s time)",
  async (kind, order, action, timing) => {
    // given
    const { a, b, sync, third } = await syncStores()
    const now = timing === "earlier" ? midnight - minute : new Date(2027, 0, 1, 12).getTime()
    const remoteAt = {
      earlier: new Date(2027, 0, 1, 0, 1).getTime(),
      same: now,
      later: now + minute,
      untimed: undefined,
      distinct: now + 10,
    }[timing]
    const local = kind === "overlapping" || kind === "split" ? [shipping, labels] : [shipping]
    const remote =
      kind === "equal" || kind === "split" ? [shipping] : kind === "overlapping" ? [printing, labels] : [printing]
    const said = new Date(2027, 0, 1).getTime()
    const seed = (repo: GitMemoryRepo, ids: string[]) =>
      changeLedger(repo, author, () => ({
        outcome: "ignored",
        ops: ids.map((id) => {
          const text = id === shipping ? "Shipping" : id === printing ? "Printing" : "Labels"
          return {
            op: "refuse",
            why: "no_target",
            id,
            t: said,
            key: JSON.stringify([id, said]),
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
    const blocked = async (repo: GitMemoryRepo, at: number) => {
      const ref = (await repo.git.run(["symbolic-ref", "HEAD"])).stdout.trim()
      const lock = join(repo.dir, ".git", ref + ".lock")
      await writeFile(lock, "", { flag: "wx" })
      try {
        await expect(show(repo, at)).rejects.toThrow()
      } finally {
        await unlink(lock)
      }
    }
    await blocked(a, now)
    expect(shown[0]).toContain("Shipping")
    expect(await batches(a)).toEqual([])
    expect(questionReceiptPending(a.dir)).toBe(true)
    if (remoteAt === undefined) {
      await changeLedger(b, author, () => ({
        outcome: "ignored",
        ops: [{ op: "asked", day: "2027-01-01", ids: remote }],
      }))
    } else await show(b, remoteAt)
    const expected: [number | undefined, string[]][] = [[remoteAt, remote]]
    if (kind === "split") {
      const c = await third()
      await seed(c.repo, [labels])
      const thirdAt = timing === "same" ? now : timing === "earlier" ? new Date(2027, 0, 1, 0, 2).getTime() : now + 20
      await show(c.repo, thirdAt)
      await c.pull()
      expected.push([thirdAt, [labels]])
    }
    // when
    if (order === "after") await sync()
    await deliverAgreementQuestions(a)
    await show(a, now + 30)
    await sync()
    // then
    expect(shown).toHaveLength(kind === "split" ? 3 : timing === "untimed" ? 1 : 2)
    if (action !== "silence") {
      const text = action === "answer" ? "Review shipping labels" : undefined
      await changeLedger(a, author, (ops) => answerAgreementQuestion(ops, shipping, text, now + 10_000, now + 10_000))
      const view = await readLedger(a)
      expect(view.refused.map((q) => q.id)).toEqual(kind === "different" ? [printing] : [])
      expect(view.rows.map((q) => q.text)).toEqual(text ? [text] : [])
    } else {
      const firstDay = shown.length
      const second = timing === "earlier" ? now + twentyHours : now + day
      if (timing === "earlier") {
        await show(a, midnight + minute)
        expect(shown).toHaveLength(firstDay)
        await show(b, second - 1)
        expect(shown).toHaveLength(firstDay)
      }
      if (timing === "earlier" && kind === "equal") {
        // Swap roles on day two. Each device must finish recovery exactly once.
        await blocked(b, second)
        await show(a, second + 10)
        await sync()
        await deliverAgreementQuestions(b)
        expected.push([second + 10, local])
        expect(shown).toHaveLength(firstDay + 2)
      } else {
        await show(b, second)
        expect(shown).toHaveLength(firstDay + 1)
      }
      expect(shown.at(-1)).toContain("Shipping")
      const count = shown.length
      await sync()
      await show(b, now + 2 * day)
      expect(shown).toHaveLength(count)
      expected.push([second, [...new Set([...local, ...remote])].sort()])
    }
    if (timing !== "same") expected.push([now, local])
    for (const repo of [a, b]) expect(await batches(repo)).toEqual(expected.toSorted())
    if (timing === "earlier" && kind === "equal") {
      const snapshots = [
        [a, await a.show("HEAD", AGREEMENTS_LOG_PATH)],
        [b, await b.show("HEAD", AGREEMENTS_LOG_PATH)],
      ] as const
      for (const [repo, log] of [...snapshots, ...snapshots]) {
        await deliverAgreementQuestions(repo)
        await show(repo, now + 3 * day)
        await sync()
        expect(await repo.show("HEAD", AGREEMENTS_LOG_PATH)).toBe(log)
      }
      expect(questionReceiptPending(b.dir)).toBe(false)
    }
    expect(questionReceiptPending(a.dir)).toBe(false)
  },
)
