import { describe, expect, test } from "bun:test"
import { admit, calculate, line, releasedEvents, takeOver, type Operation } from "./history-reference.test-support"
import { explore, runSweep } from "./history-reference-runner.test-support"

const alpha = { op: "new", id: "a", t: 1, text: "Alpha", scope: "global", key: "a1" } as const
const beta = { op: "new", id: "b", t: 2, text: "Beta", scope: "project", key: "b1" } as const
const human = { op: "add", id: "h", t: 3, text: " ALPHA ", scope: "project" } as const
const hit = { op: "breach", base: 0, id: "a", t: 4, key: "m4" } as const
const eviction: Operation = { op: "evict", t: 2, id: "a", keys: [] }
const drop: Operation = { op: "drop", t: 5, id: "a", keys: ["m4"], shown: 0 }
const log = (...ops: Operation[]) => new Set(ops)

// Bun also marks a single file selected by bun test as main.
if (import.meta.main && !expect.getState().testPath) runSweep()
else
  describe("version 12 operation set", () => {
    test("3.1-3.3 canonical bytes break ties and collapse duplicate operations", () => {
      // given
      const one: Operation = { op: "breach", base: 0, id: "a", key: "same", t: 3, text: ">" }
      const two: Operation = { ...one, text: "A" }
      // when
      const state = calculate(log(alpha, two, one, { ...one }))
      // then
      expect(line(one)).toBe('{"op":"breach","t":3,"key":"same","id":"a","text":">","base":0}\n')
      expect(line({ ...drop, keys: ["z", "a", "a"] })).toBe(line({ ...drop, keys: ["a", "z"] }))
      expect(state.rules).toMatchObject([{ text: "A", n: 1 }])
    })

    test("3.2-3.3 messages need a time, people advance the clock and a preview reuses its nonce", () => {
      // given
      const input = { op: "instruction", text: "Alpha", scope: "project", message: "m", sent: 100 } as const
      const create = admit(log(), input)
      const request = { op: "add", text: "Beta", scope: "global", clock: 0, nonce: "1234567890" } as const
      // when
      const first = admit(log(...create), request)
      const events = new Set(releasedEvents(input, create, log(...create)))
      // then
      expect(admit(log(), { ...input, sent: undefined })).toEqual([])
      expect(admit(log(), input)).toEqual(create)
      expect(admit(log(...create), input)).toEqual([])
      expect(events.size).toBe(2)
      expect(first).toEqual(admit(log(...create), request))
      expect(first).toEqual([{ op: "add", id: "1234567890", t: 101, text: "Beta", scope: "global" }])
    })

    test("3.4 a later again overcomes drop as agent or retirement with authorship preserved", () => {
      // given
      const again = { ...alpha, op: "again", key: "later", t: 6, text: "new words" } as const
      const retired = log(
        human,
        { ...human, op: "retire", by: "human", t: 5 },
        { ...again, id: "h" },
        { ...hit, id: "h", t: 8, text: "ignore" },
      )
      // when
      const revived = calculate(log(alpha, drop, again, { ...hit, text: "older" }))
      // then
      expect(revived.rules).toMatchObject([{ id: "a", state: "live", by: "agent", text: "new words", n: 0 }])
      expect(calculate(retired).rules).toMatchObject([{ id: "h", state: "live", by: "human", text: human.text }])
      expect(calculate(log(alpha, drop, { ...again, t: 4 })).rows).toEqual([])
    })

    test("3.4, 3.5, 3.12 ack cannot undo a void eviction or expose the same episode again", () => {
      // given
      const base = log(alpha, eviction)
      const first = calculate(base)
      const record = new Set(first.notices.flat().map((n) => n.token))
      // when
      const ack = admit(log(...base, hit), { op: "ack", id: "a", clock: 0 })
      const next = calculate(log(...base, hit, ...ack))
      // then
      expect(first.rules[0]?.eviction).toEqual(eviction)
      expect(first.notices.flat().map((n) => n.kind)).toEqual(["eviction"])
      expect(calculate(base, record).notices).toEqual([])
      expect(next.rules).toMatchObject([{ state: "live", n: 0, voids: [eviction], eviction: undefined }])
      expect(next.notices).toEqual([])
      expect(calculate(log(...base, hit, ...ack, { ...eviction, t: 9, keys: ["m4"] })).rules[0]?.state).toBe("evicted")
    })

    test("3.5 seen is per id, and an unseen concurrent breach survives the snapshot", () => {
      // given
      const imported = {
        op: "seen",
        id: "a",
        t: 0,
        text: "Alpha",
        scope: "project",
        by: "agent",
        n: 8,
        last: "1970-01-01",
      } as const
      const prior = log(
        imported,
        { ...imported, n: 5 },
        { ...hit, base: 8 },
        { ...hit, base: 8 },
        { op: "ack", t: 5, id: "a", keys: [], shown: 6 },
      )
      // when
      const ack = admit(prior, { op: "ack", id: "a", clock: 2 })
      // then
      expect(calculate(prior).rules).toMatchObject([{ n: 3, flag: true, last: "1970-01-01" }])
      expect(ack).toEqual([{ op: "ack", id: "a", keys: ["m4"], shown: 8, t: 6 }])
      expect(calculate(log(...prior, ...ack, { ...hit, key: "unseen", t: 2 })).rules).toMatchObject([
        { n: 1, flag: false },
      ])
    })

    test("3.5 caps imported counts before subtraction and totals before flagging or writing", () => {
      // given
      const imported = { ...alpha, op: "seen", by: "agent", n: 1_000_005 } as const
      const reset: Operation = { op: "ack", t: 2, id: "a", keys: [], shown: 999_999 }
      const prior = log(imported, hit)
      // when
      const view = calculate(prior, new Set(), 1_000_001)
      const ack = admit(prior, { op: "ack", id: "a", clock: 5 })
      // then
      expect(view.rules).toMatchObject([{ n: 1_000_000, flag: false, counting: ["m4"] }])
      expect(view.rows).toMatchObject([{ n: 1_000_000, flag: false }])
      expect(calculate(log(imported, reset)).rules[0]?.n).toBe(1)
      expect(ack).toEqual([{ op: "ack", id: "a", t: 5, keys: ["m4"], shown: 1_000_000 }])
      expect(admit(prior, { op: "drop", id: "a", clock: 5 })).toMatchObject([{ shown: 1_000_000 }])
      expect(calculate(log(...prior, ...ack)).rules[0]?.n).toBe(0)
      expect(takeOver(log(), [imported], new Set())).toMatchObject([{ n: 1_000_000 }])
      expect(line(imported)).toBe(line({ ...imported, n: 1_000_000 }))
      expect(line({ ...reset, shown: 1_000_001 })).toBe(line({ ...reset, shown: 1_000_000 }))
    })

    test("3.8 a breach on a person's rule contributes wording even when the displayed text stays human", () => {
      // given
      const add = admit(log(), { op: "add", text: "rule 2", scope: "project", clock: 1, nonce: "h" })
      const breach = admit(log(...add), { op: "breach", id: "h", message: "b", text: "rule 0", sent: 2 })
      const prior = log(...add, ...breach)
      // when
      const dropped = log(...prior, ...admit(prior, { op: "drop", id: "h", clock: 4 }))
      const instruction = { op: "instruction", message: "m", text: "rule 0", sent: 3, scope: "project" } as const
      // then
      expect(calculate(prior).rows).toMatchObject([{ text: "rule 2", by: "human" }])
      expect(admit(dropped, instruction)).toEqual([])
      expect(admit(dropped, { ...instruction, sent: 5 })).toMatchObject([{ op: "new" }])
    })

    test("3.5-3.7 group only for display, fan out writes, keep counts and snapshots per id", () => {
      // given
      const prior = log(alpha, human, hit, { ...hit, key: "k" }, { ...hit, id: "h" })
      const displayed = calculate(prior, new Set(), 2)
      // when
      const drops = admit(prior, { op: "drop", id: "h", clock: 1 })
      // then
      expect(displayed.rules.map((r) => r.n)).toEqual([2, 1])
      expect(displayed.rows).toMatchObject([{ id: "h", ids: ["a", "h"], by: "human", n: 2, flag: true }])
      expect(drops).toEqual([
        { op: "drop", id: "a", t: 5, keys: ["k", "m4"], shown: 2 },
        { op: "drop", id: "h", t: 5, keys: ["m4"], shown: 1 },
      ])
      expect(calculate(log(...prior, ...drops)).rows).toEqual([])
      expect(admit(prior, { op: "add", clock: 0, text: "alpha", scope: "global" }).map((o) => o.op)).toEqual([
        "restore",
        "restore",
      ])
    })

    test("3.8 admission respects earlier wording, protects proposals and allows refusal retries", () => {
      // given
      const message = { op: "instruction", text: "Delta", scope: "global", message: "m", sent: 42 } as const
      const proposal = { op: "propose", id: "a", key: "p", reason: "done", t: 3 } as const
      // when
      const replace = admit(log(alpha, beta, proposal), message, 2)
      const refused = admit(log(alpha, proposal), message, 1)
      // then
      expect(admit(log(alpha, { ...hit, text: "Gamma" }, drop), { ...message, text: "gamma", sent: 2 })).toEqual([])
      expect(replace).toMatchObject([{ op: "evict", id: "b", keys: [] }, { op: "new" }])
      expect(refused).toMatchObject([{ op: "refuse", t: 42 }])
      const retry = admit(log(alpha, proposal, drop, ...refused), message, 1)
      expect(retry).toMatchObject([{ op: "new", id: refused[0]?.id }])
      expect(
        calculate(log(...refused))
          .notices.flat()
          .map((n) => n.kind),
      ).toEqual(["refusal"])
      expect(calculate(log(...refused, ...retry)).notices).toEqual([])
    })

    test("3.3-3.4 retirement snapshots each id, later agent wording keeps the scope of the again", () => {
      // given
      const prior = log(alpha, human)
      const retire = admit(prior, { op: "retire", clock: 5, id: "h" })
      const again = { ...alpha, op: "again", key: "k", text: "Later", scope: "project", t: 7 } as const
      // when
      const revived = calculate(log(...prior, ...retire, again, { ...hit, t: 8, text: "Changed" }))
      // then
      expect(retire).toEqual([
        { op: "retire", t: 5, id: "a", by: "agent", text: "Alpha", scope: "global" },
        { op: "retire", t: 5, id: "h", by: "human", text: " ALPHA ", scope: "project" },
      ])
      expect(calculate(log(...retire, again, hit)).rules).toEqual([])
      expect(revived.rules).toMatchObject([
        { state: "live", text: "Changed", scope: "project" },
        { state: "retired", by: "human" },
      ])
      expect(calculate(log(alpha, drop, again, { ...eviction, t: 9 })).rules[0]?.eviction?.t).toBe(9)
    })

    test("3.3, 3.6, 3.8 one eviction per id in a victim row, including cleared keys, with local times", () => {
      // given
      const twin = { ...alpha, id: "b", t: 12, key: "twin" }
      const prior = log(alpha, twin, hit, { op: "ack", id: "a", t: 10, keys: ["m4"], shown: 0 })
      const instruction = { op: "instruction", message: "m", sent: 5, scope: "project", text: "Other" } as const
      // when
      const writes = admit(prior, instruction, 1)
      const after = log(...prior, ...writes)
      const breach = admit(after, { op: "breach", id: "a", message: "late", sent: 3 }, 1)
      // then
      expect(writes).toMatchObject([
        { op: "evict", id: "a", keys: ["m4"], t: 11 },
        { op: "evict", id: "b", keys: [], t: 13 },
        { op: "new" },
      ])
      expect(calculate(after).notices.map((ns) => ns.length)).toEqual([2])
      expect(breach.map((o) => o.id)).toEqual(["a", "b"])
      expect(calculate(log(...after, ...breach)).rows.filter((r) => r.state === "live")).toHaveLength(2)
      expect(admit(log(alpha, beta), { ...instruction, text: "Alpha" }, 1)).toMatchObject([{ op: "again" }])
      expect(admit(log(alpha, twin), instruction, 2)).toMatchObject([{ op: "new" }])
    })

    test("H6c intake remembers all receipts but only literal rules consult them", () => {
      // given
      const msg = { op: "breach", session: "s", message: "m", id: "a", sent: 123 } as const
      const events = new Set(releasedEvents(msg, admit(log(alpha), msg), log(alpha)))
      const row = { id: "a", text: "Alpha", by: "agent", scope: "project", n: 1 } as const
      // when
      const first = takeOver(log(), [row], new Set(), events)
      const later = takeOver(log(beta), [row], new Set(), events)
      // then
      expect(line({ op: "used", ev: "old" })).toBe('{"op":"used","ev":"old"}\n')
      expect(first.map((o) => o.op)).toEqual(["used", "used", "seen"])
      expect(later).toEqual(first)
      expect(admit(log(...first), msg)).toEqual([])
      expect(admit(log(...first.toReversed()), msg)).toEqual([])
      expect(admit(log(...first), { ...msg, session: "other" })).toHaveLength(1)
      expect(admit(log(...later), msg)).toEqual([])
      expect(admit(log(alpha, ...first.filter((o) => o.op === "used")), msg)).toMatchObject([{ op: "breach" }])
      expect(takeOver(log(), [], new Set(["a"]), events)).toEqual(first.filter((o) => o.op === "used"))
    })

    test("3.12 only a matching again or new closes refusal, and each reset set is a flag episode", () => {
      // given
      const refused = { op: "refuse", t: 2, id: "b", text: "Beta", key: "k" } as const
      const again = { ...alpha, op: "again", key: "k", t: 2 } as const
      const before = calculate(log(alpha, hit), new Set(), 1)
      const told = new Set(before.notices.flat().map((n) => n.token))
      // when
      const next = calculate(log(alpha, hit, { op: "ack", id: "a", t: 5, keys: [], shown: 0 }), told, 1)
      // then
      expect(next.notices.flat().map((n) => n.kind)).toEqual(["flag"])
      expect(calculate(log(alpha, hit, { ...hit, key: "extra" }), told, 1).notices).toEqual([])
      expect(calculate(log(refused, alpha, again)).refused).toEqual([refused])
      expect(calculate(log(refused, alpha, { ...again, text: " BETA " })).refused).toEqual([])
      expect(calculate(log(refused, beta)).refused).toEqual([])
      expect(calculate(log(refused, { ...refused, text: " BETA " })).notices.flat()).toHaveLength(1)
    })

    test("3.9-3.11 markers prevent takeover when a picture arrives first, unmarked legacy rows differ", () => {
      // given
      const row = { id: "legacy", text: "Alpha", scope: "global", by: "agent", n: 4, since: "1970-01-01" } as const
      // when
      const seen = takeOver(log(), [row], new Set())
      // then
      expect(seen).toMatchObject([{ op: "seen", id: "legacy", t: 0, n: 4 }])
      expect(takeOver(log(), [row], new Set([row.id]))).toEqual([])
      expect(takeOver(log(...seen), [row], new Set())).toEqual([])
      expect(takeOver(log(alpha, drop), [row], new Set())).toEqual(seen)
      expect(takeOver(log(alpha, drop), [{ ...row, since: "1970-01-02" }], new Set())).toHaveLength(1)
    })

    test("3.12 one delivery per wording, independent records and proposal lifetimes", () => {
      // given
      const p = { op: "propose", id: "a", t: 6, key: "p", reason: "obsolete" } as const
      const prior = log(alpha, human, hit, { ...hit, id: "h" }, p)
      const first = calculate(prior, new Set(), 1)
      // when
      const record = new Set(first.notices.flat().map((n) => n.token))
      const later = log(...prior, { ...alpha, op: "again", t: 7, key: "repeat" })
      // then
      expect(first.notices).toHaveLength(1)
      expect(
        first.notices
          .flat()
          .map((n) => n.kind)
          .sort(),
      ).toEqual(["flag", "flag", "proposal"])
      expect(calculate(later, record, 1).notices).toEqual([])
      expect(
        calculate(later, new Set(), 1)
          .notices.flat()
          .map((n) => n.kind),
      ).toEqual(["flag", "flag"])
    })

    test("3.8 instruction identity survives a drop, and one prior row member blocks replay on the whole row", () => {
      // given
      const m = { message: "same", sent: 10, op: "instruction", text: "Alpha", scope: "global" } as const
      const first = admit(log(alpha), m)
      const dropped = admit(log(alpha, ...first), { op: "drop", id: "a", clock: 15 })
      // when
      const changed = log(alpha, ...first, ...dropped, human)
      const breach = { message: "same", sent: 10, op: "breach", id: "a" } as const
      const proposal = { ...breach, op: "propose", reason: "done" } as const
      const expanded = log(alpha, human, ...admit(log(alpha), breach), ...admit(log(alpha), proposal))
      // then
      expect(admit(changed, { ...m, text: " ALPHA " })).toEqual([])
      expect(admit(changed, { ...m, text: "Beta" })).toMatchObject([{ op: "new" }])
      const renamed = log(alpha, ...first, { ...hit, t: 11, text: "Beta" })
      expect(admit(renamed, { ...m, text: "Beta" })).toMatchObject([{ op: "again", id: "a" }])
      expect(admit(expanded, { ...breach, id: "h" })).toEqual([])
      expect(admit(expanded, { ...proposal, id: "h" })).toEqual([])
      expect(admit(log(alpha, ...admit(log(alpha), breach)), proposal)).toHaveLength(1)
    })

    test("bounded exploration of all nine properties", () => {
      // given
      const seeds = 24
      // when
      const report = explore(1, seeds)
      // then
      expect(report.histories).toBeGreaterThan(400)
      expect(report.orders).toBeGreaterThan(8000)
      expect(report.syncs).toBeGreaterThan(1000)
      expect(report.voidChecks).toBeGreaterThan(0)
      expect(report.pictureChecks).toBeGreaterThan(0)
      expect(report.replays).toBeGreaterThan(0)
      expect(report.failures).toEqual([])
    })
  })
