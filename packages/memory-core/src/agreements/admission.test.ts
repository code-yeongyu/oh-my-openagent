import { pickAgreementQuestions } from "./questions"
import { expect, test } from "bun:test"

import { admitAgreement, proposedId, type AdmissionEvidence, type AgreementCandidate } from "./admission"
import { redactSecretLikeMaterial } from "../sync/redact"
import { extractAgreement } from "./extract-agreement"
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
  expect(admit("m", { text: "Write the tests last", about: "code", replaces: mine.id }).outcome).toBe("unclear_action")
  expect(view().rules.get(mine.id)).toMatchObject({ state: "live", n: 0, text })
})

test("#given a partner who changes their display name #when they repeat their rule #then it is still the same rule", () => {
  const { admit, say, view } = ledger()
  say("a", { ...owner(words), sender: { id: "7", label: "Ann" } })
  say("b", { ...owner(words, 3), sender: { id: "7", label: "Anna" } })
  const first = admit("a", { text: words, about: "code" })
  expect(admit("b", { text: words, about: "code" })).toMatchObject({ outcome: "repeated", id: first.id })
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
  const { view } = ledger(old)
  expect(
    extractAgreement(
      {
        action: "new",
        applies: "project",
        source: { sessionId: "s", messageId: "m" },
        date: "2027-01-02",
        quote: words,
        text: words,
        about: "code",
      },
      { ops: [old], policy, evidence: () => owner(words) },
    ),
  ).toMatchObject({ outcome: "repeated", id: old.id })
  expect(view().rows).toMatchObject([{ id: old.id, n: 2 }])
})

test("#given a full list of the person's rules #when one more comes #then none is lost", () => {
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
