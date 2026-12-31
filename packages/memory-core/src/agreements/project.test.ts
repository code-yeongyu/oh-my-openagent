import { explainAgreement } from "./explain"
import { expect, test } from "bun:test"
import { decideCommand, decideMessage } from "./decide"
import { appendLog, line, parseLog, type Op } from "./ops"
import { episodes, project } from "./project"

const id = "1111111111"
const other = "0000000000"
const scope = "project"
const text = 'Check files [about "reports"]'
const agent = { op: "new", t: 1, id, key: "a", scope, text } as const
const human = { op: "add", t: 2, id, scope, text } as const
const breach = { op: "breach", base: 0, t: 3, key: "b", id, text: "Verify" } as const
const policy = { threshold: 2, limit: 1 }
const source = { sessionId: "session", messageId: "same" }

test("3.1 and 3.3 preserve unknown lines, canonicalize keys and deduplicate physical copies", () => {
  // given
  const raw = '{"op":"ack","t":4,"id":"1111111111","keys":["a","b"],"shown":1}'
  const prior = raw + "\n" + raw + '\n{"op":"future"}\n{\n'
  // when
  const next = appendLog(prior, [{ op: "ack", id, t: 4, keys: ["b", "a", "a"], shown: 1 }, breach])
  // then
  expect(next).toBe(prior + '{"op":"breach","t":3,"key":"b","id":"1111111111","text":"Verify","base":0}\n')
  expect(parseLog(next)).toEqual({ ops: [{ op: "ack", id, t: 4, keys: ["a", "b"], shown: 1 }, breach], bad: [3, 4] })
  expect(project(parseLog(next).ops, policy).rules.size).toBe(0)
})

test("3.2 full wording, code-unit ties, monotone person clock and required send time", () => {
  // given
  const same = { ...human, text: 'ＣHECK   FILES [about "REPORTS"]' }
  const literal = { ...human, id: other, text: 'ＣHECK   FILES [about "reports"]!' }
  const later = { ...human, text: "a" }
  const earlier = { ...human, text: "Z" }
  // when
  const add = decideCommand([same], { op: "add", text, scope }, 1)
  const unknown = decideMessage([agent], { op: "breach", source, id }, policy)
  // then
  expect(add.ops).toEqual([{ ...human, op: "restore", t: 3 }])
  // C4.2 requires the canonical suffix to reach the end of the wording.
  expect(decideCommand([literal], { op: "add", text, scope }, 1).outcome).toBe("add")
  expect(project([literal, agent], policy).rows).toHaveLength(2)
  expect(decideCommand([same], { op: "add", text: "Check files", scope }, 6).outcome).toBe("add")
  expect(project([later, earlier], policy).rows[0]?.text).toBe("a")
  expect(unknown.ops).toEqual([])
})

test("3.4 person register survives rewording, retire carries authorship, drop allows only a later again", () => {
  // given
  const retired = { ...human, op: "retire", by: "human", t: 4 } as const
  const again = { ...agent, op: "again", scope: "global", t: 5, key: "c", text: "Other" } as const
  const dropped = { op: "drop", t: 4, id, keys: [], shown: 0 } as const
  // when
  const state = (...ops: Op[]) => project([...ops, breach, human], policy).rules.get(id)
  // then
  expect(state(retired)).toMatchObject({ text, scope, state: "retired", n: 1 })
  expect(state(again, retired)).toMatchObject({ text, scope, by: "human", state: "live" })
  expect(state(dropped, { ...agent, t: 7 })).toMatchObject({ state: "gone" })
  expect(state(again, dropped, { ...breach, t: 6 })).toMatchObject({
    text: 'Verify [about "reports"]',
    scope: "global",
    by: "agent",
  })
})

test("3.4 an unseen breach voids even a later eviction permanently, despite ack", () => {
  // given
  const evict = { op: "evict", t: 7, id, keys: [] } as const
  const ack = { op: "ack", t: 8, id, keys: ["b"], shown: 0 } as const
  // when
  const joined = project([evict, ack, breach, agent], policy)
  // then
  expect(joined.rows[0]).toMatchObject({ id, n: 0 })
  expect(project([evict, agent, breach, ack, { ...evict, t: 9, keys: ["b"] }], policy).evicted).toHaveLength(1)
  expect(project([human, evict], policy).rows).toHaveLength(1)
})

test("3.5 ack and losing drop subtract only observed counts, flags follow policy, proposals expire on restore", () => {
  // given
  const seen = { op: "seen", id, scope, t: 0, text, by: "agent", n: 6, last: "1970-01-01" } as const
  const proposal = { op: "propose", id, key: "c", t: 8, reason: "Old" } as const
  const ops: Op[] = [
    seen,
    { ...seen, n: 1 },
    breach,
    breach,
    { ...breach, key: "d", base: 6 },
    { op: "drop", t: 1, id, keys: ["b"], shown: 4 },
    human,
    { op: "ack", t: 7, id, keys: [], shown: 5 },
    proposal,
  ]
  // when
  const view = project(ops.toReversed(), policy)
  // then
  expect(view.rows[0]).toMatchObject({ n: 2, since: "1970-01-01", last: seen.last, status: "needs-human", proposal })
  expect(project(ops, { threshold: 3 }).rows[0]?.status).toBe("active")
  expect(project([...ops, { ...human, op: "restore", t: 9 }], policy).rows[0]?.proposal).toBeUndefined()
  expect(decideCommand(ops, { op: "ack", id }, 1).ops).toEqual([{ op: "ack", id, keys: ["b", "d"], shown: 6, t: 9 }])
})

test("3.6 and 3.7 show a single human-led row, address its members and restore every matching rule", () => {
  // given
  const ops: Op[] = [
    human,
    { ...agent, id: other, scope: "global" },
    { op: "breach", base: 0, id: other, t: 3, key: "x" },
  ]
  // when
  const view = project(ops, policy)
  const retired = decideCommand(ops, { op: "retire", id: other }, 4)
  const restored = decideCommand([...ops, ...retired.ops], { op: "add", scope, text }, 5)
  // then
  expect(view.rows).toMatchObject([{ id, ids: [id, other], by: "human", scope, n: 1 }])
  expect(explainAgreement(view, other).members).toEqual([
    { id, n: 0 },
    { id: other, n: 1 },
  ])
  expect(retired.ops).toMatchObject([
    { id, by: "human" },
    { id: other, by: "agent" },
  ])
  expect(project([...ops, ...retired.ops], policy).retired[0]?.ids).toEqual([id, other])
  expect(restored.ops).toMatchObject([
    { id: other, op: "restore" },
    { id, op: "restore" },
  ])
  const hit = decideMessage(ops, { op: "breach", id, source, sentAt: 6 }, policy)
  expect(hit.ops.filter((o) => o.op === "breach").map((o) => o.id)).toEqual([id, other])
})

test("3.12 only a matching again or new closes a refusal, each clear starts a flag episode", () => {
  // given
  const refusal = { op: "refuse", id, t: 1, key: "key", text } as const
  const again = { ...agent, op: "again", key: "key", id: other } as const
  const ops: Op[] = [agent, breach, { ...breach, key: "x" }]
  const ack = { op: "ack", id, t: 4, keys: [], shown: 0 } as const
  // when
  const flags = (all: Op[]) => episodes(project(all, policy)).map((item) => item.key)
  // then
  expect(flags([refusal, { ...again, text: "different" }])).toEqual([id])
  expect(flags([refusal, again])).toEqual([])
  expect(flags([refusal, agent])).toEqual([])
  expect(flags(ops)).not.toEqual(flags([...ops, ack]))
  expect(flags([...ops, ack, ack])).toEqual([JSON.stringify([id, [line(ack)]])])
})

test("3.1 a missing final LF never loses a complete operation or joins a fragment to the next append", () => {
  // given
  const complete = line(agent)
  const fragment = complete.slice(0, -1)
  // when
  const kept = appendLog(complete, [breach])
  const separated = appendLog(line(human) + "\n" + fragment, [breach])
  // then
  expect(parseLog(complete)).toEqual({ ops: [agent], bad: [] })
  expect(kept).toBe(complete + "\n" + line(breach) + "\n")
  expect(parseLog(kept)).toEqual({ ops: [agent, breach], bad: [] })
  expect(parseLog(fragment)).toEqual({ ops: [], bad: [1] })
  expect(separated).toBe(line(human) + "\n" + fragment + "\n" + line(breach) + "\n")
  expect(parseLog(separated)).toEqual({ ops: [human, breach], bad: [2] })
})

test("3.5 oversized counts saturate on read, calculation, acknowledgement and write", () => {
  // given
  const seen = { op: "seen", t: 0, id, by: "human", text, scope, n: Number.MAX_SAFE_INTEGER } as const
  const raw = JSON.stringify(seen)
  // when
  const parsed = parseLog(raw + "\n")
  const current = [...parsed.ops, breach]
  const ack = decideCommand(current, { op: "ack", id }, 5)
  // then
  expect(parsed.bad).toEqual([])
  expect(parsed.ops).toMatchObject([{ n: 1_000_000 }])
  expect(JSON.parse(line(seen)).n).toBe(1_000_000)
  expect(project(current, policy).rows[0]?.n).toBe(1_000_000)
  expect(ack.ops).toMatchObject([{ op: "ack", shown: 1_000_000, keys: ["b"] }])
  expect(project([...current, ...ack.ops], policy).rows[0]?.n).toBe(0)
})

test("3b CRLF is physical and later writes keep it", () => {
  // given
  const data = line(agent) + "\r\n" + line(breach) + "\r\n"
  // when
  const appended = appendLog(data, [agent, human])
  // then
  expect(parseLog(data)).toEqual({ ops: [agent, breach], bad: [] })
  expect(appended).toBe(data + line(human) + "\n")
})

test("3b a clock beyond year 9999 is unknown and cannot prevent the next command", () => {
  // given
  const data = line(agent) + "\n" + line({ op: "ack", id, t: 8640000000000000, keys: [], shown: 0 }) + "\n"
  // when
  const read = parseLog(data)
  const change = decideCommand(read.ops, { op: "retire", id }, 50)
  // then
  expect(read.bad).toEqual([2])
  expect(change.ops).toMatchObject([{ t: 50 }])
  expect(appendLog(data, change.ops).startsWith(data)).toBe(true)
})

test("a drop covers the actual wording shown after the original fields arrive", () => {
  // given
  const updated = 'Verify [about "reports"]'
  const known = [agent, breach]
  const dropped = decideCommand(known, { op: "drop", id }, 5)
  // when
  const delayed = decideMessage(
    [...known, ...dropped.ops],
    { op: "instruction", text: updated, scope, source, sentAt: 4 },
    policy,
  )
  // then
  expect(delayed.outcome).toBe("ignored")
})
