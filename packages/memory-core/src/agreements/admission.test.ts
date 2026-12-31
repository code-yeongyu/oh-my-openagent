import { expect, test } from "bun:test"

import { admitAgreement, type AdmissionEvidence, type AgreementCandidate } from "./admission"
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
      { action: "new", applies: "project", date: "2027-01-02", source: { sessionId: "s", messageId }, ...candidate },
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
  expect(decode(view().rules.get(own.id ?? "")?.text ?? "").from).toBe("Owner (u1) (u_7_x_)")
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
  ["a message nobody recorded", undefined],
  ["a message without a time", { origin: "person", text: words }],
] as const)
  test(`#given ${name} #when a rule is proposed #then the person is asked once`, () => {
    const { admit, say, view } = ledger()
    if (evidence) say("m", evidence)
    expect(admit("m", { text: words, about: "code" }).outcome).toBe("held_unknown_speaker")
    expect(admit("m", { text: words, about: "code" }).ops).toEqual([])
    expect(view().rows).toHaveLength(0)
    expect(episodes(view(), day(9)).map((item) => item.kind)).toEqual(["refusal"])
  })

test("#given a question about the time #when a model cites it for a rule #then nothing is admitted", () => {
  const { admit, say } = ledger()
  say("time", owner("What time is it?"))
  say("ko", owner("보고서는 항상 이미지로 만들어줘"))
  expect(admit("time", { text: "Never deploy on Fridays", about: "deploys" }).outcome).toBe("held_not_said")
  expect(admit("ko", { text: "배포 전에 허락을 받는다", about: "배포" }).outcome).toBe("held_not_said")
  expect(admit("ko", { text: "보고서는 이미지로 만든다", about: "보고서" }).outcome).toBe("admitted")
})

test("#given an approval #when the rule's words stand in the question before it #then both messages count", () => {
  const { admit, say } = ledger()
  say("ask", {
    origin: "agent",
    sentAt: new Date(day(1)).toISOString(),
    text: "May I merge reviewed changes on my own?",
  })
  say("yes", owner("Yes, always."))
  const candidate = { text: "Merge reviewed changes without asking", about: "merges" }
  expect(admit("yes", candidate).outcome).toBe("held_not_said")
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
  const { admit, say, view } = ledger(rule(encode({ text: words, about: "code" }), day(1), "person"))
  const [old] = view().rows
  say("m", owner("Write the tests last", 5))
  expect(admit("m", { text: "Write the tests last", about: "code", replaces: old?.id }).outcome).toBe("held_conflict")
  expect(view().rows).toMatchObject([{ id: old?.id }])
})

test("#given the same words about the same thing #when only the exception differs #then the person decides", () => {
  const { admit, say } = ledger(rule(encode({ text: words, about: "code" })))
  say("m", owner(words, 5))
  expect(admit("m", { text: words, about: "code", except: ["spikes"] }).outcome).toBe("held_conflict")
  expect(admit("m", { text: words, about: "documents" }).outcome).toBe("admitted")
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
  expect(admit("task", { text: "Stop", until: "task" })).toEqual({ outcome: "held_task_only", ops: [], receipts: [] })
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
