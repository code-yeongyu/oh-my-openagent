import { expect, test } from "bun:test"
import { historicalMessage } from "./question-ledger.test-support"
import { decideCommand } from "./decide"
import { line, parseLog, type Op } from "./ops"
import { effectiveLog } from "./effective-log"
import { project } from "./project"
import { pickAgreementQuestions } from "./questions"
import { decode } from "./row-fields"
import { DEFAULT_AGREEMENTS_POLICY as policy } from "./types"
import { expectedRules, randomSteps, type Step } from "./question-model.test-support"

const start = Date.UTC(2027, 0, 1)

function compare(ops: Op[], history: Step[], original: string, where: string) {
  const actual = project(ops, { threshold: 3 })
    .rows.map((r) => {
      const { text, about } = decode(r.text)
      return text + (about === "C#" ? "#" : "")
    })
    .sort()
    .join(",")
  const expected = expectedRules(history, original)
  if (actual !== expected) return where + " expected " + expected + " got " + actual
}

function partition(seed: number, logs: string[][]) {
  let state = seed
  const pick = (n: number) => (((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n) | 0
  const rows = [...new Set(logs.flat())]
  const bytes = (lines: string[]) => {
    const log = effectiveLog(parseLog(lines.join("\n")).ops)
    return JSON.stringify([
      log.ops.map(line),
      [...log.closed],
      [...log.hidden],
      [...log.roots].map(([id, op]) => [id, line(op)]),
    ])
  }
  const original = bytes(rows)
  const devices = Array.from({ length: 2 + pick(2) }, () => new Set<string>())
  while (rows.length) {
    const index = pick(rows.length)
    const [item] = rows.splice(index, 1)
    if (!item) throw Error("Missing line")
    devices[pick(devices.length)]?.add(item)
  }
  return bytes(devices.flatMap((d) => [...d])) === original
}

function exercise(seed: number) {
  const { base, send, original, devices } = randomSteps(seed)
  const logs: string[][] = []
  const histories: Step[][] = []
  const initial: Step[] = [
    { at: base, kind: "save", rule: "Wait" },
    { at: base + 1, kind: "save", rule: "Check#" },
  ]
  for (const steps of devices) {
    const ops: Op[] = []
    const history: Step[] = []
    let question: string | undefined
    let wait: string | undefined
    let sharp: string | undefined
    for (const step of [...initial, ...steps]) {
      const { kind, at, rule, replace } = step
      const clock = start + at
      if (kind === "ask") {
        const batch = pickAgreementQuestions(ops, 3, clock)
        if (batch) ops.push(batch.line)
      } else if (kind === "retire") {
        const id = rule === "Wait" ? wait : sharp
        if (!id) throw Error("Missing rule")
        ops.push(...decideCommand(ops, { op: "retire", id }, clock).ops)
      } else {
        const message = at === send ? original : kind === "no" ? "No" : kind === "yes" ? "Yes" : rule
        const result = historicalMessage(
          {
            action: "new",
            date: "2027-01-01",
            quote: step.quote ?? message,
            source: { sessionId: "room", messageId: String(at) },
            text: rule.replace("#", ""),
            about: rule.endsWith("#") ? "C#" : "C",
            conflictsWith: kind === "hold" ? wait : undefined,
            replaces: replace ? wait : undefined,
            question: kind === "no" || kind === "yes" ? question : undefined,
            decline: kind === "no",
          },
          {
            ops,
            policy,
            now: start + 10000,
            evidence: () => ({ origin: "person", text: message, sentAt: new Date(clock).toISOString() }),
          },
        )
        if (kind === "hold") question = result.id
        if (rule === "Wait") wait = result.id
        if (rule === "Check#") sharp = result.id
        ops.push(...result.ops)
      }
      history.push(step)
      const failure = compare(ops, history, original, kind + " mode " + (seed % 10))
      if (failure) return failure
    }
    logs.push(ops.map(line))
    histories.push(history)
  }
  if (!partition(seed, logs)) return "view changed after repartition"
  const orders =
    logs.length === 2
      ? [
          [0, 1],
          [1, 0],
        ]
      : [
          [0, 1, 2],
          [0, 2, 1],
          [1, 0, 2],
          [1, 2, 0],
          [2, 0, 1],
          [2, 1, 0],
        ]
  for (const order of orders) {
    const union = new Set<string>()
    const history: Step[] = []
    for (const i of order) {
      for (const op of logs[i] ?? []) union.add(op)
      history.push(...(histories[i] ?? []))
      if (i === order[0]) continue
      const replay = parseLog([...union].join("\n"))
      if (replay.bad.length) throw Error("Invalid replay")
      const failure = compare(replay.ops, history, original, "join mode " + (seed % 10))
      if (failure) return failure
    }
  }
}

for (let part = 0; part < 200; part++) {
  test("independent question histories part " + part + " end", () => {
    // given
    const failures = new Map<string, number>()
    // when
    for (let seed = 1 + part * 100; seed <= 100 + part * 100; seed++) {
      const failure = exercise(seed)
      if (failure && !failures.has(failure)) failures.set(failure, seed)
    }
    // then
    expect(Object.fromEntries(failures)).toEqual({})
  })
}

test("the model counts a later occurrence of a quote and leaves the gap independent", () => {
  // given
  const message = "Check first. Lint C. Check first for C."
  const history: Step[] = [
    { at: 1, kind: "hold", rule: "Check", quote: "Check first for C" },
    { at: 1, kind: "save", rule: "Verify", quote: "Check first" },
    { at: 1, kind: "save", rule: "Lint", quote: "Lint C" },
  ]
  // when
  const rules = expectedRules(history, message)
  // then
  expect(rules).toBe("Lint")
  const repeated: Step = { at: 1, kind: "hold", rule: "Check", quote: "Check first" }
  expect(expectedRules([repeated, ...history.slice(1)], message)).toBe("Lint")
})

test("the model applies the latest decline even to a replacement sent before either question", () => {
  // given
  const history: Step[] = [
    { at: 1, kind: "save", rule: "Wait" },
    { at: 2, kind: "save", rule: "Check", replace: true },
    { at: 3, kind: "hold", rule: "Check" },
    { at: 4, kind: "ask", rule: "Check" },
    { at: 5, kind: "no", rule: "Check" },
    { at: 6, kind: "save", rule: "Check", replace: true },
    { at: 7, kind: "hold", rule: "Check" },
    { at: 8, kind: "ask", rule: "Check" },
    { at: 9, kind: "no", rule: "Check" },
  ]
  // when
  const rules = expectedRules(history, "Check")
  // then
  expect(rules).toBe("Wait")
  expect(expectedRules([...history, { at: 10, kind: "save", rule: "Check", replace: true }], "Check")).toBe("Check")
})
