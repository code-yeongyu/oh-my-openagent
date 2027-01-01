import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { decideCommand, decideMessage } from "./decide"
import { sourceEventKey } from "./events"
import { agreementId } from "./format"
import { type Op } from "./ops"
import { draw, takeOver } from "./picture"
import { episodes, project } from "./project"

const id = "abcdefabcd"
const text = "Use Bun"
const scope = "global"
const source = { sessionId: "s", messageId: "m" }
const instruction = { op: "instruction", text, scope, source, sentAt: 3 } as const
const agent = { op: "new", t: 1, id, text, scope, key: "a" } as const
const policy = { threshold: 1, limit: 1 }
const evict = { op: "evict", id, t: 2, keys: [] } as const
const header = "---\ndescription: Agreements\n---\n\n"
const row = "- [global] Use Bun <!-- id: abcdefabcd; by: agent; n: 3; since: 1970-01-01; status: needs-human -->"
const marked = row.replace(" -->", "; log: s -->")

test("3.3 and 3.8 derive repeatable ids from message and time, ignoring fork session", () => {
  // given
  const key = JSON.stringify(["m", 3])
  const expected = createHash("sha256")
    .update(JSON.stringify(["use bun", key]))
    .digest("hex")
    .slice(0, 10)
  // when
  const created = decideMessage([], instruction, policy)
  const fork = decideMessage([], { ...instruction, source: { ...source, sessionId: "fork" } }, policy)
  // then
  for (const [decision, sessionId] of [
    [created, "s"],
    [fork, "fork"],
  ] as const) {
    expect(decision.ops).toEqual([
      { op: "new", id: expected, scope, text, key, t: 3 },
      { op: "used", ev: sourceEventKey(expected, { ...source, sessionId }), sent: 3 },
      { op: "used", ev: sourceEventKey(agreementId(text), { ...source, sessionId }) },
    ])
  }
})

test("3.8 only an instruction increasing the row count can evict, and it evicts a whole untouched row", () => {
  // given
  const other = { ...agent, id: "aaaaaaaaaa", t: 10 }
  const next = { ...instruction, text: "Run tests" }
  const proposal = { op: "propose", source, id, sentAt: 20, reason: "Expired" } as const
  // when
  const admitted = decideMessage([agent, other], next, policy)
  const proposed = decideMessage([agent, other], proposal, policy)
  const refused = decideMessage([agent, other, ...proposed.ops], next, policy)
  // then
  expect(admitted.ops.filter((o) => o.op !== "used")).toMatchObject([
    { op: "new" },
    { op: "evict", t: 11, id: other.id },
    { op: "evict", t: 3, id },
  ])
  expect(episodes(project([agent, other, ...admitted.ops], policy)).map((e) => e.kind)).toEqual([
    "eviction",
    "eviction",
  ])
  expect(episodes(project([agent, other, ...proposed.ops], policy)).map((e) => e.kind)).toEqual([
    "proposal",
    "proposal",
  ])
  expect(refused.ops).toMatchObject([{ op: "refuse", text: next.text }])
  expect(decideMessage([agent, other, ...proposed.ops, ...refused.ops], next, policy)).toEqual({
    outcome: "refuse",
    ops: [],
  })
  expect(decideMessage([agent, ...refused.ops], next, policy).outcome).toBe("new")
  expect(
    decideMessage([agent, other], instruction, { ...policy, limit: 0 })
      .ops.filter((o) => o.op !== "used")
      .map((o) => o.op),
  ).toEqual(["again", "again"])
})

test("3.8 a breach revives over capacity and deduplicates by op, id and key", () => {
  // given
  const ops: Op[] = [agent, evict, { ...agent, id: "9999999999", text: "Full" }]
  const message = { op: "breach", source, sentAt: 4, id } as const
  // when
  const admitted = decideMessage(ops, message, policy)
  const joined = [...ops, ...admitted.ops]
  // then
  expect(project(joined, policy).rows).toHaveLength(2)
  expect(decideMessage(joined, message, policy).ops).toEqual([])
  expect(decideMessage(joined, instruction, policy).outcome).toBe("again")
})

test("H6c all migrations record released receipts independently of the row", () => {
  // given
  const event = sourceEventKey(id, source)
  const picture = header + row + "\n<!-- agreement-event: " + event + " -->\n"
  const message = { op: "breach", source, sentAt: 9, id } as const
  // when
  const ops = takeOver(picture, [])
  const later = ops.filter((o) => o.op !== "used")
  // then
  expect(ops).toMatchObject([
    { op: "used", ev: event },
    { op: "seen", n: 3, id, t: 0 },
  ])
  expect(decideMessage(ops, message, policy, picture).ops).toEqual([])
  expect(decideMessage(later, message, policy, picture).outcome).toBe("breach")
  expect(takeOver(picture.replace(row, marked), later)).toEqual([{ op: "used", ev: event }])
  expect(decideMessage([...ops, agent], message, policy).outcome).toBe("breach")
  const proposed = decideMessage(later, { ...message, op: "propose", reason: "Outdated" }, policy)
  expect(decideMessage([...ops, ...proposed.ops], message, policy).outcome).toBe("breach")
  expect(draw(picture, ops)).toContain("log: l")
  expect(takeOver(draw(picture, ops), ops)).toEqual([])
})

test("sixth seed 18: drops block earlier instructions but allow independent released rules", () => {
  // given
  const ops: Op[] = [
    agent,
    { op: "breach", base: 0, id, t: 2, key: "b", text: "Check tests" },
    { op: "drop", t: 5, id, keys: ["b"], shown: 0 },
  ]
  const picture = header + row.replace(id, "cccccccccc")
  // when
  const early = decideMessage(ops, instruction, policy)
  // then
  expect(early.ops).toEqual([])
  expect(decideMessage(ops, { ...instruction, sentAt: 6 }, policy).outcome).toBe("new")
  const imported = takeOver(picture, ops)
  expect(imported).toEqual(takeOver(picture, []))
  expect(project([...ops, ...imported], policy).rows).toMatchObject([{ id: "cccccccccc" }])
  expect(project([...ops, ...takeOver(header + row, ops)], policy).rules.get(id)?.state).toBe("gone")
  expect(takeOver(picture.replace("agent", "human"), ops)).toMatchObject([{ by: "human" }])
  expect(takeOver(picture.replace("01-01", "01-02"), ops)).toMatchObject([{ by: "agent" }])
})

test("3.10 a picture-only id stays verbatim until creation arrives, even across a redraw", () => {
  // given
  const picture = header + marked + "\n"
  // when
  const held = draw(picture, [evict])
  // then
  expect(held).toContain(marked)
  expect(takeOver(held, [evict])).toEqual([])
  expect(decideMessage([evict], { op: "breach", source, sentAt: 7, id }, policy, held).ops).toEqual([])
  expect(draw(held, [agent, evict])).toBe(header.trimEnd() + "\n\n")
})

test("3.8 replay survives drop and joining a second id behind a row", () => {
  // given
  const first = decideMessage([], instruction, policy).ops
  const created = first[0]
  if (created?.op !== "new") throw new Error("missing creation")
  const dropped: Op = { op: "drop", id: created.id, t: 4, keys: [], shown: 0 }
  // when
  const replay = decideMessage([...first, dropped, agent], { ...instruction, text: "USE BUN!" }, policy)
  // then
  expect(replay.ops).toEqual([])
  for (const message of [
    { op: "breach", id: created.id, source, sentAt: 5 },
    { op: "propose", id: created.id, source, sentAt: 5, reason: "outdated" },
  ] as const) {
    const original = decideMessage(first, message, policy)
    expect(original.ops.map((o) => o.op)).toEqual([message.op, "used", "used"])
    expect(decideMessage([...first, ...original.ops, agent], { ...message, id }, policy).ops).toEqual([])
  }
})

test("3.8 seed 16814: a merged retirement cannot erase the wording dropped on the other device", () => {
  // given
  const options = { threshold: 3, limit: 1 }
  const x = {
    op: "instruction",
    text: "rule 0",
    scope: "project",
    sentAt: 124336411,
    source: { sessionId: "s", messageId: "m0" },
  } as const
  const id = "07aa9f7f62"
  const b = [...decideMessage([], x, options).ops]
  b.push(...decideCommand(b, { op: "retire", id }, 124342411).ops)
  const a = [...decideMessage([], x, options).ops]
  a.push(
    ...decideMessage(
      a,
      {
        op: "breach",
        id,
        text: "rule 2",
        sentAt: 154109584,
        source: { sessionId: "s", messageId: "m10" },
      },
      options,
    ).ops,
  )
  a.push(...decideCommand(a, { op: "drop", id }, 154110584).ops)
  // when
  const joined = [...a, ...b].reverse()
  const y = { ...instruction, text: "rule 2", sentAt: 124349411, source: { sessionId: "s", messageId: "m13" } }
  const result = decideMessage(joined, y, options)
  // then
  expect(b.filter((o) => o.op !== "used").map((op) => op.op)).toEqual(["new", "retire"])
  expect(a.filter((o) => o.op !== "used").map((op) => op.op)).toEqual(["new", "breach", "drop"])
  expect(result.ops).toEqual([])
  expect(decideMessage(joined, { ...y, sentAt: 154110585 }, options).outcome).toBe("new")
})

test("a marked drawing waits for its log and cannot become a standing rule", () => {
  // given
  const words = 'Check [about "docs"] [until 2020-01-01]'
  const prior = marked.replace(text, words)
  const picture = header + prior + "\n"
  const logged = [{ ...agent, text: words }]
  // when
  const held = draw(picture, [])
  const edited = held.replace(words, "Check")
  // then
  expect(takeOver(held, [])).toEqual([])
  expect(held).toContain(prior)
  expect(takeOver(edited, logged)).toEqual([])
  expect(draw(edited, logged)).not.toContain("Check")
})
