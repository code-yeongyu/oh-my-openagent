import { expect, test } from "bun:test"
import { historicalMessage, type Historical } from "./question-ledger.test-support"
import { decideCommand } from "./decide"
import { line, parseLog, type Op } from "./ops"
import { draw } from "./picture"
import { parseAgreementsLedger } from "./format"
import { project } from "./project"
import { pickAgreementQuestions } from "./questions"
import { DEFAULT_AGREEMENTS_POLICY as policy } from "./types"

function shuffle(seed: number) {
  const actions = ["hold", "ask", "answer", "decline", "retire", "replace", "late", "reporter", "join", "replay"]
  for (let i = actions.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const j = Math.floor((seed / 4294967296) * (i + 1))
    const next = actions[j]
    const last = actions[i]
    if (!next || !last) throw Error("Invalid shuffle")
    actions[j] = last
    actions[i] = next
  }
  return actions
}

function play(seed: number, forced = false) {
  // given two devices with the same rules and a shared original message
  const start = Date.UTC(2027, 0, 1)
  let ops: Op[] = []
  let now = start + 10
  function save(id: string, t: number, input: Partial<Historical>, device = ops) {
    const result = historicalMessage(
      { action: "new", date: "2027-01-01", source: { sessionId: "s", messageId: id }, quote: id, ...input },
      { ops: device, policy, now, evidence: () => ({ origin: "person", text: id, sentAt: new Date(t).toISOString() }) },
    )
    device.push(...result.ops)
    return result.outcome === "repeated" ? undefined : result.id
  }
  const c = save("First", start, { text: "Check", about: "C" })
  const sharp = save("Second", start + 1, { text: "Check", about: "C#" })
  if (!c || !sharp) throw Error("Missing seed")
  const other = [...ops]
  const pending = { text: "Check", about: "C", except: ["CI"], conflictsWith: c }
  let question: string | undefined
  let asked = Infinity
  let closed = false
  let declined = false
  let joined = false
  let replacement: string | undefined
  const actions = shuffle(seed)
  if (forced) actions.unshift("hold", "ask", "decline")
  let picture: string | undefined
  let independent: string | undefined
  const mode = seed % 5
  // when
  for (const action of actions) {
    now++
    if (action === "hold" && !question) question = save("Original", start + 2, pending)
    if (action === "ask" && question) {
      const batch = pickAgreementQuestions(ops, 3, now)
      if (batch) {
        ops.push(batch.line)
        asked = now
      }
    }
    if (question && (action === "answer" || action === "decline")) {
      const decline = action === "decline"
      const t = decline || seed % 2 ? now : start + 3
      save(action, t, { question, decline, text: "Verify", about: "C", replaces: c })
      if (!closed && asked < t) {
        closed = true
        declined = decline
      }
    }
    if (action === "retire") ops.push(...decideCommand(ops, { op: "retire", id: sharp }, now).ops)
    if (action === "replace") {
      replacement = save("Replace", now, { text: "Pause", about: "C", replaces: c })
      closed = true
    }
    if (action === "late" && declined) save("Original", start + 2, { ...pending, replaces: c })
    if (action === "reporter") {
      const fields = { text: "Verify", about: "C" }
      const id = save("Original", start + 2, fields, joined ? ops : other)
      if (forced && !joined && id) {
        const row = project(other, { threshold: 3 }).rules.get(id)
        if (!row) throw Error("Missing offline rule")
        if (mode === 1) {
          other.push(...decideCommand(other, { op: "add", scope: "project", text: row.text }, now).ops)
          independent = id
        }
        if (mode === 2) other.push(...decideCommand(other, { op: "retire", id }, now).ops)
        if (mode === 3) other.push({ op: "seen", id, t: start, text: row.text, scope: "project", by: "agent", n: 5 })
        if (mode === 2 || mode === 3) independent = save("Later", now + 2, fields, other)
        if (mode === 4) independent = save("Earlier", start + 1, fields, other)
      }
    }
    if (action === "join") {
      picture = draw(undefined, other, 3, now)
      ops.push(...other)
      joined = true
    }
    if (action === "replay" || action === "join") ops = parseLog([...ops, ...ops].reverse().map(line).join("\n")).ops
    // then
    const view = project(ops, { threshold: 3 })
    if (joined && independent) {
      const survivor = view.rows.find((r) => r.id === independent)
      if (!survivor) return mode === 1 ? "lost human" : "lost repeat"
      if (mode === 1 && survivor.by !== "human") return "lost owner"
      if (mode === 3 && (survivor.n !== 5 || survivor.status !== "needs-human")) return "lost breaches"
    }
    if (declined && picture) {
      picture = draw(picture, ops, 3, now)
      if (parseAgreementsLedger(picture).items.some((r) => ![c, sharp, replacement, independent].includes(r.id)))
        return "picture"
    }
    if (ops.some((o) => o.op === "answer" && o.t <= asked)) return "premature"
    if (declined && view.rows.some((r) => ![c, sharp, replacement, independent].includes(r.id))) return "declined"
    if (question && view.refused.some((r) => r.id === question) === closed) return closed ? "reopened" : "unrelated"
  }
}

test("shuffled reports, answers and joins preserve the person's decision at every step", () => {
  // given
  const failures = new Map<string, number>()
  // when
  for (let seed = 1; seed <= 400; seed++) {
    const fault = play(seed) ?? play(seed, true)
    if (fault && !failures.has(fault)) failures.set(fault, seed)
  }
  // then
  expect(Object.fromEntries(failures)).toEqual({})
})
