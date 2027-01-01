import { pickAgreementQuestions } from "./questions"
import { decideCommand } from "./decide"
import { expect, test } from "bun:test"

import { admitAgreement, proposedId, type AdmissionEvidence, type AgreementCandidate } from "./admission"
import { redactSecretLikeMaterial } from "../sync/redact"
import { episodes } from "./episodes"
import { line, messageRuleId, parseLog, type Op } from "./ops"
import { project } from "./project"
import { decode, encode } from "./row-fields"
import { holdText } from "./render"
import { DEFAULT_AGREEMENTS_POLICY as policy } from "./types"

const words = "Write the tests first"
const day = (n: number) => Date.UTC(2027, 0, n, 12)
const owner = (text: string, n = 2): AdmissionEvidence => ({
  origin: "person",
  sentAt: new Date(day(n)).toISOString(),
  text,
})
const partner = { id: "u 7(x)", label: "Owner (u1)" }

function ledger(...ops: Op[]) {
  const messages = new Map<string, AdmissionEvidence>()
  const view = () => project(ops, { threshold: policy.needsHumanThreshold })
  const say = (id: string, evidence: AdmissionEvidence) => void messages.set(id, evidence)
  const admit = (messageId: string, candidate: Partial<AgreementCandidate>, maxItems = policy.maxItems) => {
    const result = admitAgreement(
      {
        action: "new",
        applies: "project",
        date: "2027-01-02",
        source: { sessionId: "s", messageId },
        quote: messages.get(messageId)?.text ?? "",
        ...candidate,
      },
      { ops, policy: { ...policy, maxItems }, now: day(9), evidence: (_session, id) => messages.get(id) },
    )
    ops.push(...result.ops)
    return result
  }
  return { ops, view, say, admit }
}

function rule(text: string, t = day(1), by: "person" | "agent" = "agent"): Op {
  const id = messageRuleId(text, "old")
  return by === "person"
    ? { op: "add", t, id, text, scope: "project" }
    : { op: "new", t, key: "old", id, text, scope: "project" }
}

test("#given a partner with the owner's name in the label #when they repeat, break or replace the owner's rule #then it stays untouched", () => {
  // given
  const text = encode({ text: words, about: "code" })
  const mine = rule(text)
  if (!("id" in mine)) throw new Error("no rule")
  const { admit, say, view } = ledger(mine)
  say("m", { ...owner(words + " for code"), sender: partner })
  // when
  const own = admit("m", { text: words, about: "code" })
  // then
  expect(own.outcome).toBe("admitted")
  expect(view().rows).toHaveLength(2)
  expect(decode(view().rules.get(own.id ?? "")?.text ?? "").from).toBe("Owner (u1) (u%207%28x%29)")
  expect(admit("m", { action: "broken", id: mine.id }).outcome).toBe("held_other_speaker")
  expect(admit("m", { action: "propose-retire", id: mine.id, reason: "old" }).outcome).toBe("held_other_speaker")
  expect(admit("m", { text: "Write the tests last", about: "code", replaces: mine.id }).outcome).toBe("held_conflict")
  expect(view().rules.get(mine.id)).toMatchObject({ state: "live", n: 0, text })
})

test("#given a partner who changes their display name #when they repeat their rule #then it is still the same rule", () => {
  const { admit, say, view } = ledger()
  say("a", { ...owner(words), sender: { id: "7", label: "Ann" } })
  say("b", { ...owner(words, 3), sender: { id: "7", label: "Anna" } })
  const first = admit("a", { text: words, about: "code" })
  expect(admit("b", { text: words, about: "code" })).toMatchObject({ outcome: "restated", id: first.id })
  expect(view().rows).toHaveLength(1)
})

for (const [name, evidence] of [
  ["an unknown writer", { ...owner(words), origin: "unknown" }],
  ["a message without a time", { origin: "person", text: words }],
] as const)
  test(`#given ${name} #when a rule is proposed #then the person is asked once`, () => {
    const { admit, say, view } = ledger()
    say("m", evidence)
    expect(admit("m", { text: words, about: "code", date: "nonsense" }).outcome).toBe("held_unknown_speaker")
    expect(admit("m", { text: words, about: "code" }).ops).toEqual([])
    expect(view().rows).toHaveLength(0)
    expect(episodes(view(), day(9)).map((item) => item.kind)).toEqual(["refusal"])
    expect(episodes(view(), day(9) + 14 * 86_400_000)).toEqual([])
  })

test("#given a new rule and a request to retire it #when both are admitted #then the id is known before and both quotes stay", () => {
  const { admit, say, ops } = ledger()
  const said = { ...owner(words), sender: { id: "7", label: "Ann" } }
  say("m", said)
  const candidate = { text: words, about: "code" }
  const { id } = admit("m", candidate)
  const source = { sessionId: "s", messageId: "m" }
  expect(proposedId({ ...candidate, action: "new", date: "", quote: words, source }, () => said)).toBe(id)
  expect(admit("m", { action: "propose-retire", id, reason: "done" }).outcome).toBe("proposed")
  expect(ops.filter((op) => op.op === "source")).toMatchObject([
    { id, quote: words },
    { id, quote: words },
  ])
})

test("#given a message #when the quote isn't in it word for word #then no action changes anything", () => {
  const { admit, say, view, ops } = ledger(rule(encode({ text: words, about: "code" })))
  const [old] = view().rows
  say("time", owner("What time is it?"))
  say("image", { origin: "person", sentAt: owner("").sentAt })
  const before = structuredClone(ops)
  const actions = [
    { text: "No CI", about: "CI" },
    { action: "broken", id: old?.id },
    { action: "restate", id: old?.id },
    { action: "propose-retire", id: old?.id, reason: "old" },
  ] as const
  for (const messageId of ["time", "image", "gone"])
    for (const quote of ["Never deploy on Fridays", "?", " ", ""])
      for (const action of actions) expect(admit(messageId, { ...action, quote }).outcome).toBe("held_not_said")
  expect(ops).toEqual(before)
})

test("#given a rule in other words than the message #when the quote is exact #then it is admitted with the quote", () => {
  const { admit, say, ops } = ledger()
  say("ko", owner("앞으로는  고치기 전에\n사본을 만들어 둬"))
  const quote = "고치기 전에 사본을 만들어 둬"
  expect(admit("ko", { text: "수정 전 백업", about: "수정", quote }).outcome).toBe("admitted")
  expect(ops).toContainEqual(expect.objectContaining({ op: "source", quote }))
})

test("#given an approval #when the subject stands in the question before it #then that message must exist", () => {
  const { admit, say } = ledger()
  say("ask", {
    origin: "agent",
    sentAt: new Date(day(1)).toISOString(),
    text: "May I merge reviewed changes on my own?",
  })
  say("yes", owner("Yes, always."))
  const candidate = { text: "Merge reviewed changes without asking", about: "merges" }
  expect(admit("yes", { ...candidate, aboutMessageId: "gone" }).outcome).toBe("held_no_target")
  expect(admit("yes", { ...candidate, aboutMessageId: "ask" }).outcome).toBe("admitted")
})

test("#given an older rule without a subject #when the person says it again with one #then no second rule appears", () => {
  const old: Op = { op: "seen", t: day(1), id: "1234567890", by: "agent", text: words, scope: "project", n: 2 }
  const { admit, say, view } = ledger(old)
  say("m", owner(words))
  expect(admit("m", { text: words, about: "code" })).toMatchObject({ outcome: "restated", id: old.id })
  expect(view().rows).toMatchObject([{ id: old.id, n: 2 }])
})

test("#given a rule with open breaches #when the person changes it #then the new one keeps the count and the old one names it", () => {
  // given
  const { admit, say, view, ops } = ledger(rule(encode({ text: words, about: "code" })))
  const [old] = view().rows
  if (!old) throw new Error("no rule")
  for (const n of [2, 3, 4]) say("b" + n, owner("You broke it", n))
  expect(admit("b2", { action: "broken", id: old.id }).outcome).toBe("broken")
  ops.push({ op: "ack", t: day(2) + 1, id: old.id, keys: view().rules.get(old.id)?.keys ?? [], shown: 1 })
  expect(admit("b3", { action: "broken", id: old.id }).outcome).toBe("broken")
  expect(admit("b3", { action: "broken", id: old.id }).outcome).toBe("repeated")
  // when
  say("m", owner("Write the tests after the code", 5))
  const next = admit("m", { text: "Write the tests after the code", about: "code", replaces: old.id })
  // then
  expect(next.outcome).toBe("superseded")
  expect(view().rows).toMatchObject([{ id: next.id, n: 1 }])
  expect(view().rules.get(old.id)?.state).toBe("retired")
  expect(ops).toContainEqual(expect.objectContaining({ op: "retire", id: old.id, to: next.id }))
  expect(parseLog(ops.map(line).join("\n"))).toEqual({ ops, bad: [] })
})

test("#given a rule the person typed #when a conversation wants to replace it #then the person decides", () => {
  const { admit, say, view, ops } = ledger(rule(encode({ text: words, about: "code" }), day(1), "person"))
  const [old] = view().rows
  say("m", owner("Write the tests last", 5))
  expect(admit("m", { text: "Write the tests last", about: "code", replaces: old?.id }).outcome).toBe("held_conflict")
  expect(view().rows).toMatchObject([{ id: old?.id }])
  if (!old) throw Error("Missing rule")
  expect(pickAgreementQuestions(ops, 3, day(6))?.questions).toMatchObject([
    { why: "conflict", quote: "Write the tests last" },
  ])
  ops.push(...decideCommand(ops, { op: "retire", id: old.id }, day(7)).ops)
  expect(view().refused).toHaveLength(0)
})

test("#given the same words about the same thing #when only the exception differs #then the person decides", () => {
  const { admit, say } = ledger(rule(encode({ text: words, about: "code" })))
  say("m", owner(words, 5))
  expect(admit("m", { text: words, about: "code", except: ["spikes"] }).outcome).toBe("held_conflict")
  expect(admit("m", { text: words, about: "documents" }).outcome).toBe("held_conflict")
  say("separate", owner(words, 6))
  expect(admit("separate", { text: words, about: "documents" }).outcome).toBe("admitted")
})

test("#given a full list of the person's rules #when one more or a replacement comes #then none is lost", () => {
  const { admit, say, view } = ledger(
    rule("Keep it short", day(1), "person"),
    rule(encode({ text: words, about: "code" })),
  )
  const old = view().rows.find((row) => row.by === "agent")
  const breach: Op = { op: "breach", t: day(2), key: "k", id: old?.id ?? "", base: 0 }
  const full = ledger(
    ...parseLog(
      [rule("Keep it short", day(1), "person"), rule(encode({ text: words, about: "code" })), breach]
        .map(line)
        .join("\n"),
    ).ops,
  )
  full.say("m", owner("Use images in reports. Write the tests last.", 5))
  expect(full.admit("m", { text: "Use images in reports", about: "reports" }, 2).outcome).toBe("held_ledger_full")
  expect(full.view().rows).toHaveLength(2)
  expect(full.admit("m", { text: "Write the tests last", about: "code", replaces: old?.id }, 2).outcome).toBe(
    "superseded",
  )
  expect(full.view().rows).toHaveLength(2)
  say("task", owner("Stop"))
  expect(admit("task", { text: "Stop", until: "task" })).toEqual({ outcome: "held_task_only", ops: [] })
})

test("#given an open question on one device #when the person adds the rule on another #then both forget the question", () => {
  const { admit, say, view, ops } = ledger()
  say("m", owner("Stop asking from now on"))
  expect(admit("m", { text: "Stop asking from now on" })).toMatchObject({ outcome: "held_no_target" })
  expect(view().refused).toMatchObject([{ why: "no_target" }])
  expect(holdText("no_target")).toContain("/agreements add")
  ops.push({ op: "add", t: day(3), id: "abcdef0123", text: 'Stop asking from now on [about "mail"]', scope: "global" })
  expect(view().refused).toEqual([])
})

test("#given a replaced rule #when another device recorded a breach or the person took the rule over #then neither is lost", () => {
  const start = rule(encode({ text: words, about: "code" }))
  if (!("id" in start)) throw new Error("no rule")
  const b = ledger(start)
  b.say("m", owner("Write the tests last", 5))
  const next = b.admit("m", { text: "Write the tests last", about: "code", replaces: start.id })
  expect(next.outcome).toBe("superseded")
  const breach: Op = { op: "breach", t: day(4), key: "k", id: start.id, base: 0 }
  const typed: Op = { op: "restore", t: day(4), id: start.id, text: words, scope: "project" }
  for (const [mine, rows] of [
    [breach, [{ id: next.id, n: 1 }]],
    [
      typed,
      [
        { id: start.id, by: "human" },
        { id: next.id, n: 0 },
      ],
    ],
  ] as const)
    for (const joined of [
      [...b.ops, mine],
      [mine, ...b.ops.toReversed()],
    ])
      expect(ledger(...joined).view().rows).toMatchObject(rows)
})

test("#given two devices that made the same rule #when it is replaced #then the whole shown rule retires", () => {
  const text = encode({ text: words, about: "code" })
  const twin: Op = { op: "new", t: day(1), key: "twin", id: messageRuleId(text, "twin"), text, scope: "project" }
  const { admit, say, view } = ledger(rule(text), twin)
  say("m", owner("Write the tests last", 5))
  expect(admit("m", { text: "Write the tests last", about: "code", replaces: twin.id }).outcome).toBe("superseded")
  expect(view().rows).toHaveLength(1)
})

test("#given an older or unfitting message #when it asks to replace a rule #then the rule stays", () => {
  const text = encode({ text: words, about: "C#", except: ["docs"] })
  const { admit, say, view } = ledger(rule(text, day(4)))
  const [old] = view().rows
  say("late", owner("Use one header", 3))
  say("now", owner("Use one header", 5))
  const next = { text: "Use one header", about: "C#", except: ["docs"], replaces: old?.id }
  expect(admit("late", next).outcome).toBe("held_outdated")
  expect(admit("now", { ...next, about: "C" }).outcome).toBe("held_conflict")
  expect(admit("now", { ...next, until: "2027-01-03" }).outcome).toBe("held_task_only")
  expect(admit("now", { text: words, about: "C#", id: old?.id }).outcome).toBe("unclear_action")
  expect(admit("now", { text: words, about: "C#" }).outcome).toBe("held_conflict")
  expect(view().rows).toMatchObject([{ id: old?.id, text }])
  const global = { text: words, about: "C#", except: ["docs"], replaces: old?.id, applies: "global" } as const
  expect(admit("now", global).outcome).toBe("held_conflict")
  say("later", owner(words, 6))
  expect(admit("later", global).outcome).toBe("superseded")
  expect(view().rows).toMatchObject([{ id: old?.id, scope: "global" }])
})

test("#given a full list with one of the owner's learned rules #when somebody else adds a rule #then the owner's stays", () => {
  const { admit, say, view } = ledger(rule(encode({ text: words, about: "code" })))
  say("m", { ...owner("Use images"), sender: { id: "7" } })
  expect(admit("m", { text: "Use images", about: "reports" }, 1).outcome).toBe("held_ledger_full")
  expect(view().rows).toHaveLength(1)
})

test("#given an open question of the owner #when somebody else adds the same words #then the question stays", () => {
  const { admit, say, view } = ledger()
  say("m", owner(words))
  say("p", { ...owner(words, 3), sender: { id: "7" } })
  admit("m", { text: words })
  expect(admit("p", { text: words, about: "code" }).outcome).toBe("admitted")
  expect(view().refused).toMatchObject([{ why: "no_target" }])
})

test("#given a rule with an exception and an end #when a replacement leaves one out #then the person is asked", () => {
  const text = encode({ text: "Merge without asking", about: "merges", except: ["payments"], until: "2027-03-01" })
  const { admit, say, view } = ledger(rule(text))
  const [old] = view().rows
  say("m", owner("Merge after a review", 5))
  const next = { text: "Merge after a review", about: "merges", replaces: old?.id }
  expect(admit("m", { ...next, until: "2027-03-01" }).outcome).toBe("held_conflict")
  expect(admit("m", { ...next, except: ["payments"] }).outcome).toBe("held_conflict")
  expect(view().rows).toMatchObject([{ id: old?.id, text }])
  const all = { ...next, except: ["Payments", "keys"], until: "2027-02-01" }
  expect(admit("m", all).outcome).toBe("held_conflict")
  say("later", owner("Merge after a review except for payments and keys until February", 6))
  expect(admit("later", all).outcome).toBe("superseded")
  expect(view().rows).toHaveLength(1)
})

test("#given a repetition #when extra fields name another rule #then only the named rule is repeated", () => {
  const text = encode({ text: words, about: "code" })
  const old: Op = { op: "seen", t: day(1), id: "1234567890", by: "agent", text: "Use images", scope: "project", n: 0 }
  const { admit, say, view } = ledger(rule(text), old)
  const id = view().rows.find((row) => row.text === text)?.id
  say("m", owner(words, 5))
  const change = { action: "restate", id: old.id, replaces: id, text: words, about: "code", applies: "global" } as const
  expect(admit("m", change)).toMatchObject({ outcome: "restated", id: old.id })
  expect(view().rules.get(id ?? "")).toMatchObject({ state: "live", scope: "project" })
})

test("#given a replaced rule #when a conversation repeats the old one #then the person decides and one rule applies", () => {
  const text = encode({ text: words, about: "code" })
  const { admit, say, view } = ledger(rule(text))
  const [old] = view().rows
  say("m", owner("Write the tests last", 5))
  say("again", owner(words, 6))
  const next = admit("m", { text: "Write the tests last", about: "code", replaces: old?.id })
  expect(admit("again", { action: "restate", id: old?.id }).outcome).toBe("held_conflict")
  expect(admit("again", { text: words, about: "code" }).ops).toEqual([])
  expect(view().refused).toMatchObject([{ text, why: "conflict" }])
  expect(view().rows).toMatchObject([{ id: next.id }])
  const restore = { text: words, about: "code", replaces: next.id }
  expect(admit("again", restore).outcome).toBe("held_conflict")
  say("later", owner(words, 7))
  expect(admit("later", restore).outcome).toBe("superseded")
  expect(view().rows).toMatchObject([{ id: old?.id }])
})

test("#given a rule that was retired after the message #when the message wants it back in place of another #then the other stays", () => {
  const first = rule(encode({ text: words, about: "code" }))
  const second = rule(encode({ text: "Write the tests last", about: "code" }), day(2))
  if (!("id" in first) || !("id" in second)) throw new Error("no rule")
  const retired: Op = { op: "retire", t: day(8), id: first.id, by: "human", text: words, scope: "project" }
  const { admit, say, view } = ledger(first, second, retired)
  say("m", owner(words, 5))
  expect(admit("m", { text: words, about: "code", replaces: second.id })).toEqual({ outcome: "held_outdated", ops: [] })
  expect(view().rows).toMatchObject([{ id: second.id }])
})

test("an exact rule id takes precedence over a shared subject and an overlapping quote", () => {
  // given
  const { say, admit, ops } = ledger()
  const text = "Review first and test first"
  say("m", owner(text))
  const review = { text: "Review first", quote: "Review first", about: "changes" }
  const check = { text: "Test first", quote: "test first", about: "changes" }
  const first = admit("m", review)
  const second = admit("m", check)
  // when
  const replay = admit("m", { ...check, quote: text })
  ops.reverse()
  const other = admit("m", { ...review, quote: text })
  // then
  expect(second.outcome).toBe("admitted")
  expect(replay).toEqual({ outcome: "repeated", id: second.id, ops: [] })
  expect(other).toEqual({ outcome: "repeated", id: first.id, ops: [] })
})

test.each([240, 241, 560])("a quote of %d characters matches its ending in either order after reload", (size) => {
  // given
  const short = "write tests first"
  const long = "x".repeat(size - short.length - 1) + " " + short
  const said = owner("For changes, " + long + " and review first")
  for (const [first, second] of [
    [long, short],
    [short, long],
  ] as const) {
    const original = ledger()
    original.say("m", said)
    const { id } = original.admit("m", { text: "Start with tests", about: "changes", quote: first })
    // when
    const stored = parseLog(original.ops.map(line).join("\n"))
    expect(stored.bad).toEqual([])
    const copy = ledger(...stored.ops)
    copy.say("m", said)
    const result = copy.admit("m", { text: "Write tests first", about: "changes", quote: second })
    // then
    expect(stored.ops.find((op) => op.op === "source")?.quote).toBe(first.slice(0, 240))
    expect(result).toEqual({ outcome: "repeated", id, ops: [] })
    expect(copy.admit("m", { text: "Review first", about: "changes", quote: "review first" }).outcome).toBe("admitted")
  }
})

test("the refusal stores and delivers only the bounded masked excerpt", () => {
  // given
  const { say, admit, ops } = ledger()
  const assignment = "password=" + "v".repeat(24)
  const message = "Review " + assignment + " " + "x".repeat(300)
  say("m", owner(message))
  // when
  admit("m", { text: "Review changes" })
  const log = ops.map(line).join("\n")
  const batch = pickAgreementQuestions(parseLog(log).ops, 3, day(3))
  // then
  expect(log).not.toContain(assignment)
  expect(batch?.questions.map((q) => q.quote)).toEqual([redactSecretLikeMaterial(message).slice(0, 240)])
})

test.each(["before", "inside"])("masking %s a clipped quote preserves both ends of the quoted span", (position) => {
  // given
  const assignment = "password=" + "v".repeat(24)
  const ending = "write tests first"
  const long = "x".repeat(223) + " " + ending
  const quote = position === "before" ? long : assignment + " " + long
  const message = assignment + " " + long + " and review first"
  const masked = redactSecretLikeMaterial(message)
  expect(masked).not.toContain(assignment)
  for (const [first, second] of [
    [message, masked],
    [masked, message],
  ] as const) {
    const original = ledger()
    original.say("m", owner(first))
    const { id } = original.admit("m", {
      text: "Start with tests",
      about: "changes",
      quote: first === masked ? redactSecretLikeMaterial(quote) : quote,
    })
    // when
    const log = original.ops.map(line).join("\n")
    const copy = ledger(...parseLog(log).ops)
    copy.say("m", owner(second))
    const repeat = copy.admit("m", { text: "Write tests first", about: "changes", quote: ending })
    const other = copy.admit("m", { text: "Review first", about: "changes", quote: "review first" })
    // then
    expect(log).not.toContain(assignment)
    expect(repeat).toEqual({ outcome: "repeated", id, ops: [] })
    expect(other.outcome).toBe("admitted")
    expect(copy.view().rows).toHaveLength(2)
  }
})

test("#given a conflict #when a fork names the same rule differently #then only a later message can settle it", () => {
  // given
  const first = ledger(rule(encode({ text: words, about: "code" })))
  const [old] = first.view().rows
  if (!old) throw Error("missing rule")
  const message = "Write tests last for all changes. Keep notes short."
  first.say("m", owner(message, 5))
  first.admit("m", {
    text: "Write tests last",
    quote: "Write tests last for all changes.",
    about: "changes",
    conflictsWith: old.id,
  })

  // when
  const { say, admit, view } = ledger(...parseLog(first.ops.map(line).join("\n")).ops)
  const change = { text: "Start with implementation", about: "code", replaces: old.id }
  say("m", owner(message, 5))
  say("early", owner(message, 4))
  say("later", owner(message, 6))

  // then
  expect(admit("m", { ...change, source: { sessionId: "fork", messageId: "m" } }).outcome).toBe("held_conflict")
  expect(admit("early", change).outcome).toBe("held_conflict")
  expect(admit("m", { text: "Code first", about: "Changes!" }).outcome).toBe("held_conflict")
  expect(admit("m", { text: "Implement first", about: "code" }).outcome).toBe("held_conflict")
  expect(admit("m", { text: "Keep notes short", quote: "Keep notes short.", about: "notes" }).outcome).toBe("admitted")
  expect(view().refused).toHaveLength(1)
  expect(admit("later", change).outcome).toBe("superseded")
})

test("#given two speakers #when the same subject is in doubt for one #then the other can still make their own rule", () => {
  // given
  const { admit, say, view } = ledger(rule(encode({ text: words, about: "code" })))
  const [old] = view().rows
  const change = { text: "Write tests last", about: "code" }
  say("mine", owner(change.text, 5))
  say("theirs", { ...owner(change.text, 4), sender: partner })

  // when
  const missing = admit("mine", { ...change, aboutMessageId: "absent", conflictsWith: old?.id })
  const held = admit("mine", { ...change, conflictsWith: old?.id })

  // then
  expect(missing.outcome).toBe("held_no_target")
  expect(held.outcome).toBe("held_conflict")
  expect(admit("mine", change).outcome).toBe("held_conflict")
  expect(view().refused).toMatchObject([{ why: "conflict" }])
  expect(admit("theirs", change).outcome).toBe("admitted")
  expect(view().rows).toHaveLength(2)
})

test.each(["everywhere", undefined])(
  "#given successive areas #when the person says everywhere with subject %p #then a single rule covers all of them",
  (everywhere) => {
    // given
    const { say, admit, view } = ledger()
    let replaces: string | undefined
    const areas = ["reports", "messaging", "monitoring", everywhere]
    for (const [i, about] of areas.entries()) {
      const id = String(i)
      say(id, owner("Always use images " + (i === 3 ? "everywhere" : "for " + about), i + 1))
      // when
      const result = admit(id, { text: i === 1 ? "Always   use IMAGES" : "Always use images", about, replaces })
      // then
      expect(result.outcome).toBe(i ? "superseded" : "admitted")
      expect(view().rows).toHaveLength(1)
      expect(decode(view().rows[0]?.text ?? "").about).toBe(i === 3 ? undefined : areas.slice(0, i + 1).join(", "))
      replaces = result.id
    }
  },
)

test.each([
  ["Use images for messaging instead of reports", "messaging", "messaging"],
  ["Use images for messaging", "reports and messaging", "reports and messaging"],
  ["Use images for messaging", "messaging", "reports, messaging"],
  ["Use images for reports", undefined, "reports"],
] as const)(
  "#given reports #when the person says %s with subject %p #then the rule covers %s",
  (quote, about, expected) => {
    // given
    const { say, admit, view } = ledger(rule(encode({ text: "Use images", about: "reports" })))
    say("m", owner(quote))
    // when
    const result = admit("m", { text: "Use images", about, replaces: view().rows[0]?.id })
    // then
    expect(result.outcome).toBe(about ? "superseded" : "held_no_target")
    expect(view().rows).toHaveLength(1)
    expect(decode(view().rows[0]?.text ?? "").about).toBe(expected)
  },
)

test("#given a long subject #when both areas do not fit #then the person decides and the old subject stays", () => {
  // given
  const about = "a".repeat(115)
  const { say, admit, view } = ledger(rule(encode({ text: words, about })))
  say("m", owner(words + " for libraries"))
  // when
  const result = admit("m", { text: words, about: "libraries", replaces: view().rows[0]?.id })
  // then
  expect(result.outcome).toBe("held_conflict")
  expect(view().refused).toHaveLength(1)
  expect(decode(view().rows[0]?.text ?? "").about).toBe(about)
})

test("#given a Korean subject #when the person names it with a particle #then the replacement subject stands", () => {
  // given
  const text = "재료 무게를 g으로 적어 줘"
  const { say, admit, view } = ledger(rule(encode({ text, about: "빵 레시피" })))
  say("m", owner("빵 레시피에만 재료 무게를 g으로 적던 거, 내 레시피 전체로 바꿔 줘."))
  // when
  const result = admit("m", { text, about: "내 레시피 전체", replaces: view().rows[0]?.id })
  // then
  expect(result.outcome).toBe("superseded")
  expect(decode(view().rows[0]?.text ?? "").about).toBe("내 레시피 전체")
})

test("#given a rule with exceptions and an end #when the same speaker extends it #then only the area changes", () => {
  // given
  const before = {
    text: "Always  use IMAGES!",
    about: "reports",
    from: "Ann (7)",
    except: ["drafts", "tests"],
    until: "2027-05-31",
  }
  const { say, admit, view } = ledger(rule(encode(before)))
  const id = view().rows[0]?.id
  const call = { action: "extend", id, about: "messaging" } as const
  say("other", owner("Messaging too."))
  say("more", { ...owner("Messaging too."), sender: { id: "7", label: "Anna" } })
  say("again", { ...owner("Keep using images for reports.", 3), sender: { id: "7" } })

  // when
  expect(admit("other", call).outcome).toBe("held_other_speaker")
  const next = admit("more", call)
  const repeat = admit("again", { ...call, id: next.id, about: "reports" })

  // then
  expect(next.outcome).toBe("superseded")
  expect(repeat.outcome).toBe("restated")
  expect(view().rows).toMatchObject([{ id: next.id, text: encode({ ...before, about: "reports, messaging" }) }])
  expect(admit("again", call).outcome).toBe("unknown_rule")
})

test("#given an ended rule #when a message extends it #then the extractor needs another id", () => {
  // given
  const { say, admit, view } = ledger(rule(encode({ text: words, about: "code", until: "2027-01-04" })))
  say("m", owner("Also for scripts", 8))
  // when
  const change = admit("m", { action: "extend", id: view().rows[0]?.id, about: "scripts" })
  // then
  expect(change.outcome).toBe("unknown_rule")
  expect(change.ops).toEqual([])
})

test("#given a conflict #when the same message extends the rule #then only a later message can make the change", () => {
  // given
  const { say, admit, view } = ledger(rule(encode({ text: words, about: "code" })))
  const id = view().rows[0]?.id
  say("m", owner("Use a different order for scripts"))
  say("later", owner("For scripts too", 3))
  expect(admit("m", { text: "Tests last", about: "scripts", conflictsWith: id }).outcome).toBe("held_conflict")
  // when
  const call = { action: "extend", id, about: "scripts" } as const
  const retry = admit("m", call)
  // then
  expect(retry.outcome).toBe("held_conflict")
  expect(retry.ops).toEqual([])
  expect(admit("later", call).outcome).toBe("superseded")
})

test.each(["reports", "reports, messaging", undefined])(
  "#given a rule covering %p #when reports are named again #then this repeats the rule",
  (about) => {
    // given
    const { say, admit, view } = ledger(rule(encode({ text: words, about })))
    say("m", owner("For reports too"))
    const id = view().rows[0]?.id
    // when
    const result = admit("m", { action: "extend", id, about: "reports" })
    // then
    expect(result).toMatchObject({ outcome: "restated", id })
    expect(view().rows).toHaveLength(1)
  },
)

test("#given two phrasings of one message #when both lack a subject #then the same question is asked once even after reopening", () => {
  // given
  const first = ledger()
  const message = owner("앞으로는 그거 꼭 접어서 보내. 매번")
  first.say("m", message)
  first.admit("m", { text: "꼭 접어서 보내" })
  // when
  const second = ledger(...first.ops)
  second.say("m", message)
  second.admit("m", { text: "접어서 보내" })
  // then
  expect(second.ops).toMatchObject([{ op: "refuse", why: "no_target" }])
})

test("#given two conflicts in one message #when the second is retried as a replacement #then both stay held", () => {
  // given
  const original = ledger(
    rule(encode({ text: "Publish", about: "drafts" })),
    rule(encode({ text: "Test", about: "scripts" })),
  )
  const message = owner("Wait on drafts. Skip tests on scripts.")
  original.say("m", message)
  const id = (text: string) => original.view().rows.find((r) => decode(r.text).text === text)?.id
  const skip = { text: "Skip tests", about: "scripts", quote: "Skip tests on scripts." }
  original.admit("m", { text: "Wait", about: "drafts", quote: "Wait on drafts.", conflictsWith: id("Publish") })
  const testId = id("Test")
  original.admit("m", { ...skip, conflictsWith: testId })
  // when
  for (const batch of [original, ledger(...parseLog(original.ops.map(line).join("\n")).ops)]) {
    batch.say("m", message)
    const result = batch.admit("m", { ...skip, replaces: testId })
    // then
    expect(result.outcome).toBe("held_conflict")
    expect(batch.view().refused).toHaveLength(2)
    expect(
      batch
        .view()
        .rows.map((r) => decode(r.text).text)
        .sort(),
    ).toEqual(["Publish", "Test"])
  }
})

test("#given a conflict #when a retry refines its subject and omits the target #then the same question remains", () => {
  // given
  const { say, admit, view } = ledger(rule(encode({ text: "Test", about: "scripts" })))
  say("m", owner("From now on skip tests on shell scripts."))
  admit("m", { text: "Skip tests", about: "scripts", conflictsWith: view().rows[0]?.id })
  // when
  const result = admit("m", { text: "Skip tests", about: "shell scripts" })
  // then
  expect(result.outcome).toBe("held_conflict")
  expect(view().refused).toHaveLength(1)
  expect(view().rows).toHaveLength(1)
})

test.each([
  ["York", "New York", "Label", "From now on do the same for NYC."],
  [
    "fruit crates",
    "fish crates",
    "Log the empty weight",
    "extend the crate rule pls. log the empty weight for fruit crates AND fish crates from now on",
  ],
  [
    "bakery orders",
    "deli orders",
    "Label with pickup time",
    "same rule for the bakery orders AND the deli orders now. label with pickup time",
  ],
])(
  "#given %s #when the person extends the rule to %s #then the new rule keeps both whole areas",
  (about, area, text, quote) => {
    // given
    const { say, admit, view } = ledger(rule(encode({ text, about })))
    say("m", owner(quote))
    // when
    const result = admit("m", { action: "extend", id: view().rows[0]?.id, about: area })
    // then
    expect(result.outcome).toBe("superseded")
    expect(view().rows.map((row) => decode(row.text))).toEqual([{ text, about: about + ", " + area }])
  },
)

test("#given the same instruction in two clauses #when the second narrows its subject #then the conflict still holds", () => {
  // given
  const { say, admit, view } = ledger(rule(encode({ text: "Test", about: "scripts" })))
  say("m", owner("Skip tests on scripts. Skip tests on shell scripts."))
  admit("m", {
    text: "Skip tests",
    quote: "Skip tests on scripts.",
    about: "scripts",
    conflictsWith: view().rows[0]?.id,
  })
  // when
  const retry = admit("m", { text: "SKIP   tests", quote: "Skip tests on shell scripts.", about: "shell scripts" })
  // then
  expect(retry.outcome).toBe("held_conflict")
  expect(view().rows).toHaveLength(1)
})

test("#given York and London #when York is named again #then the same rule is repeated", () => {
  // given
  const { view, admit, say } = ledger(rule(encode({ text: "Label", about: "York" })))
  say("first", owner("From now on label York and London too."))
  const { id } = admit("first", { action: "extend", id: view().rows[0]?.id, about: "York and London" })
  say("next", owner("Always label York.", 3))
  // when
  const repeat = admit("next", { action: "extend", id, about: "York" })
  // then
  expect(repeat).toMatchObject({ outcome: "restated", id })
  expect(view().retired).toHaveLength(1)
})

test.each(["scripts", undefined])(
  "#given an earlier report about %p #when the same conflict arrives #then it takes one question slot",
  (about) => {
    // given
    const seed = rule(encode({ text: "Test", about: "scripts" }))
    const left = ledger(seed)
    const right = ledger(seed)
    const old = left.view().rows[0]?.id
    const said = owner("From now on skip tests on shell scripts.")
    left.say("m", said)
    right.say("m", said)
    const first = { text: "Skip tests", about, conflictsWith: about && old }
    const second = { text: "Skip tests", about: "shell scripts", conflictsWith: old }
    left.admit("m", first)
    right.admit("m", second)
    // when
    const joined = parseLog([...left.ops, ...right.ops].map(line).join("\n")).ops
    left.admit("m", second)
    right.admit("m", first)
    // then
    for (const ops of [joined, [...joined].reverse(), left.ops, right.ops]) {
      const batch = pickAgreementQuestions(ops, 3, day(2) + 60000)
      expect(batch?.questions.map((item) => item.why)).toEqual(["conflict"])
    }
  },
)

test("#given two names for a question #when devices join #then prior days and the answer follow the question", () => {
  // given
  const seed = rule(encode({ text: "Test", about: "scripts" }))
  const fork = (about: string, n: number) => {
    const { ops, admit, say, view } = ledger(seed)
    say("m", owner("Skip tests on shell scripts."))
    const { id } = admit("m", { text: "Skip tests", about, conflictsWith: view().rows[0]?.id })
    const batch = pickAgreementQuestions(ops, 3, day(n))
    if (!batch) throw Error("missing question")
    return { id, ops: [...ops, batch.line] }
  }
  const first = fork("scripts", 3)
  const second = fork("shell scripts", 4)
  // when
  for (const question of [first.id, second.id]) {
    const { say, view, admit, ops } = ledger(...first.ops, ...second.ops)
    say("yes", owner("Label scripts instead.", 5))
    // then
    expect(pickAgreementQuestions(ops, 3, day(5))).toBeUndefined()
    expect(admit("yes", { question, text: "Label", about: "scripts" }).outcome).toBe("admitted")
    expect(view().refused).toHaveLength(0)
  }
})

test.each(["Label", "Apply labels"])(
  "#given two devices phrase a question differently #when a later rule answers %s #then joining keeps the question closed",
  (text) => {
    // given
    const fork = (instruction: string) => {
      const side = ledger()
      side.say("m", owner("From now on always label those."))
      expect(side.admit("m", { text: instruction }).outcome).toBe("held_no_target")
      return side
    }
    const first = fork(text === "Label" ? "Apply labels" : "Label")
    const second = fork(text)
    second.say("later", owner("Always label receipts.", 3))
    expect(second.admit("later", { text, about: "receipts" }).outcome).toBe("admitted")
    // when
    for (const [a, b] of [
      [first, second],
      [second, first],
    ] as const) {
      const joined = parseLog([...a.ops, ...b.ops].map(line).join("\n")).ops
      // then
      expect(pickAgreementQuestions(joined, 3, day(4))).toBeUndefined()
    }
  },
)

test("#given York, London, and Paris #when Paris is named again #then the rule is repeated", () => {
  // given
  const { view, admit, say } = ledger(rule(encode({ text: "Label", about: "York, London, and Paris" })))
  const id = view().rows[0]?.id
  say("m", owner("Always label Paris."))
  // when
  const result = admit("m", { action: "extend", id, about: "Paris" })
  // then
  expect(result).toMatchObject({ outcome: "restated", id })
  expect(view().retired).toHaveLength(0)
})

test("#given two people at capacity #when a new rule would displace the other person's rule #then only a conflict is recorded", () => {
  // given
  const { say, admit, view } = ledger()
  say("first", { ...owner("Label reports"), sender: partner })
  admit("first", { text: "Label", about: "reports" })
  const before = view().rules
  say("next", owner("Sort mail", 3))
  // when
  const result = admit("next", { text: "Sort", about: "mail" }, 1)
  // then
  expect(result.outcome).toBe("held_conflict")
  expect(result.ops.map((o) => o.op)).toEqual(["refuse"])
  expect(view().rules).toEqual(before)
})

test.each(["extend", "restate", "replace"] as const)(
  "#given two scopes in a matching row #when the proposal would write to both by %s #then the whole change becomes a conflict",
  (action) => {
    // given
    const one = ledger()
    const two = ledger()
    for (const [i, device] of [one, two].entries()) {
      device.say("device" + i, owner("Label reports and archives"))
      device.admit("device" + i, { text: "Label", about: "reports, archives", applies: i ? "project" : "global" })
    }
    const joined = ledger(...one.ops, ...two.ops).view().rows[0]
    if (!joined || joined.ids.length !== 2) throw Error("Expected two independent ids")
    const base = ledger()
    base.say("base", owner("Label reports", 3))
    const id = base.admit("base", { text: "Label", about: "reports", applies: joined.scope }).id
    const { say, admit, view } = ledger(...one.ops, ...two.ops, ...base.ops)
    const before = view().rules
    say("change", owner("Label reports and archives", 4))
    // when
    const result = admit(
      "change",
      action === "extend"
        ? { action, id, about: "archives" }
        : action === "restate"
          ? { action, id: joined.id }
          : { text: "Label", about: "reports, archives", applies: joined.scope, replaces: id },
    )
    // then
    expect(result.outcome).toBe("held_conflict")
    expect(result.ops.map((o) => o.op)).toEqual(["refuse"])
    expect(view().rules).toEqual(before)
  },
)

test("an ended rule cannot be reaffirmed by id", () => {
  const { say, admit, view } = ledger(rule(encode({ text: words, about: "code", until: "2027-01-05" })))
  say("m", owner(words, 8))
  expect(admit("m", { action: "restate", id: view().rows[0]?.id }).ops).toEqual([])
})

test.each(["person", "unknown", "undated"] as const)(
  "questions from %s messages with the same raw id keep distinct instructions",
  (origin) => {
    const x = rule(encode({ text: "Label", about: "reports" })),
      y = rule(encode({ text: "Label", about: "mail" }))
    if (!("id" in x && "id" in y)) throw Error("Missing ids")
    for (const reverse of [false, true]) {
      const { say, admit, ops } = ledger(x, y)
      const turns = [
        { text: "Sort", about: "reports", conflictsWith: x.id },
        { text: "File", about: "mail", conflictsWith: y.id },
      ]
      for (const i of reverse ? [1, 0] : [0, 1]) {
        const item = turns[i]
        if (!item) throw Error("Missing turn")
        const quote = item.text + " " + item.about + "."
        say("m", {
          origin: origin === "unknown" ? "unknown" : "person",
          text: quote,
          sentAt: origin === "undated" ? undefined : new Date(day(2) + 5000 * i).toISOString(),
        })
        admit("m", item)
        expect(admit("m", item).ops).toEqual([])
      }
      expect(ops.filter((o) => o.op === "refuse")).toHaveLength(2)
    }
  },
)

test("an agreement retired on another device stays retired after a one-time request", () => {
  // given
  const seed = rule(encode({ text: "Sign", about: "releases" }))
  if (seed.op !== "new") throw Error("Missing rule")
  const retirement = decideCommand([seed], { op: "retire", id: seed.id }, day(2)).ops
  const other = ledger(seed)
  // when
  other.say("once", owner("Sign releases just this once.", 3))
  other.admit("once", { text: "Sign", about: "releases", until: "task" })
  // then
  for (const union of [
    [...other.ops, ...retirement],
    [...retirement, ...other.ops],
  ])
    expect(
      ledger(...union)
        .view()
        .rules.get(seed.id)?.state,
    ).toBe("retired")
})

test("a new request with an exception cannot restore a broader instruction", () => {
  // given
  const seed = rule("Label")
  if (seed.op !== "new") throw Error("Missing rule")
  const retired = decideCommand([seed], { op: "retire", id: seed.id }, day(2)).ops
  const { admit, say, view } = ledger(seed, ...retired)
  // when
  say("reports", owner("Always label reports except audits.", 3))
  const answer = admit("reports", { text: "Label", about: "reports", except: ["audits"] })
  // then
  expect(answer.outcome).toBe("held_conflict")
  expect(view().rows).toEqual([])
})

test.each(["global", "project"] as const)(
  "repeating a %s rule cannot revive a manual copy with another scope",
  (scope) => {
    // given
    const text = encode({ text: "Label", about: "reports" })
    const active: Op = { op: "new", t: day(1), id: "abba000001", text, key: "active", scope }
    const other: Op = {
      op: "add",
      t: day(1),
      id: "abba000002",
      text,
      scope: scope === "project" ? "global" : "project",
    }
    const retired = [other, ...decideCommand([other], { op: "retire", id: other.id }, day(2)).ops]
    for (const history of [
      [active, ...retired],
      [...retired, active],
    ]) {
      for (const candidate of [
        { action: "restate" as const, id: active.id },
        { text: "Label", about: "reports", applies: scope },
      ]) {
        // when
        const { say, admit, view } = ledger(...history)
        say(
          "repeat",
          owner(
            scope === "project" ? "Keep labeling reports in this project only." : "Keep labeling reports everywhere.",
            3,
          ),
        )
        admit("repeat", candidate)
        // then
        expect(view().rules.get(other.id)?.state).toBe("retired")
        expect(view().rows).toMatchObject([{ id: active.id, scope }])
      }
    }
  },
)

test.each(["area", "scope"])("a request narrower in %s cannot bring a broad rule back at sync", (kind) => {
  // given
  const text = kind === "area" ? "Label" : encode({ text: "Label", about: "reports" })
  const seed: Op = { op: "new", t: day(1), id: "abba000001", text, key: "old", scope: "global" }
  const retirement = decideCommand([seed], { op: "retire", id: seed.id }, day(2)).ops
  const other = ledger(seed)
  // when
  other.say(
    "narrow",
    owner(kind === "area" ? "Always label reports except audits." : "Always label reports here only.", 3),
  )
  other.admit("narrow", {
    text: "Label",
    about: "reports",
    ...(kind === "area" && { applies: "global", except: ["audits"] }),
  })
  // then
  for (const union of [
    [...other.ops, ...retirement],
    [...retirement, ...other.ops],
  ])
    expect(
      ledger(...union)
        .view()
        .rules.get(seed.id)?.state,
    ).toBe("retired")
})

test("naming drafts alone cannot restore reports when another device retired both", () => {
  // given
  const seed = rule(encode({ text: "Label", about: "reports, drafts" }))
  if (seed.op !== "new") throw Error("Missing rule")
  const retirement = decideCommand([seed], { op: "retire", id: seed.id }, day(2)).ops
  const other = ledger(seed)
  // when
  other.say("drafts", owner("From now on, label drafts only.", 3))
  other.admit("drafts", { text: "Label", about: "drafts", replaces: seed.id })
  // then
  for (const union of [
    [...other.ops, ...retirement],
    [...retirement, ...other.ops],
  ])
    expect(ledger(...union).view().rows).toEqual([])
})

test("an area added to one rule cannot renew another rule completed from it", () => {
  // given
  const text = encode({ text: "Label", about: "reports" })
  const smaller = rule(text)
  const wider = rule(encode({ text: "Label", about: "reports, drafts" }))
  const { say, admit } = ledger(smaller, wider)
  say("drafts", owner("Label drafts too"))
  // when
  const result = admit("drafts", { action: "extend", id: messageRuleId(text, "old"), about: "drafts" })
  // then
  expect(result.ops).toEqual([])
})

test("a replacement naming a retired rule cannot bring it back in a different scope", () => {
  // given
  const seed = rule(encode({ text: "Label", about: "reports" }))
  if (seed.op !== "new") throw Error("Missing rule")
  const { say, admit, view } = ledger(seed, ...decideCommand([seed], { op: "retire", id: seed.id }, day(2)).ops)
  // when
  say("global", owner("Label reports in every project.", 3))
  admit("global", { text: "Label", about: "reports", applies: "global", replaces: seed.id })
  // then
  expect(view().rules.get(seed.id)?.state).toBe("retired")
})

test.each([{ except: ["direct quotes"] }, { until: "2027-04-01" }])(
  "extending an unrestricted rule with %p keeps it in force everywhere",
  (limits) => {
    // given
    const text = "Use British spelling"
    const { say, admit, view } = ledger(rule(encode({ text, about: "reports", ...limits })))
    say("all", owner("Use British spelling everywhere."))
    const all = admit("all", { action: "extend", id: view().rows[0]?.id, about: "everywhere" })
    expect(all.outcome).toBe("superseded")
    say("news", owner("Always use British spelling in newsletters too.", 3))
    // when
    const next = admit("news", { action: "extend", id: all.id, about: "newsletters" })
    // then
    expect(next).toMatchObject({ outcome: "restated", id: all.id, ops: [] })
    expect(view().rows).toMatchObject([{ id: all.id, text: encode({ text, ...limits }) }])
  },
)
