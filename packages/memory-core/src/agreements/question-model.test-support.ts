// A small vocabulary of human actions. The oracle has no dependency on the ledger.
export type Step = {
  at: number
  kind: "hold" | "ask" | "yes" | "no" | "retire" | "save"
  rule: string
  quote?: string
  replace?: boolean
}

// Mark each character that could have been quoted, including overlapping occurrences.
function positions(message: string, quote: string) {
  const chars = new Set<number>()
  for (let i = 0; i < message.length; i++) {
    if (!message.startsWith(quote, i)) continue
    for (let j = i; j < i + quote.length; j++) chars.add(j)
  }
  return chars
}

function overlaps(message: string, a: string, b: string) {
  const left = positions(message, a)
  const right = positions(message, b)
  return [...left].some((i) => right.has(i))
}

// This vocabulary uses distinct rule names for different subjects (Check and Check#).
const name = (event: Step) => event.rule.trim().toLowerCase().split(/\s+/u).join(" ")

export function expectedRules(history: readonly Step[], message: string) {
  const events = history.toSorted((a, b) => a.at - b.at)
  const holds = events.filter((e) => e.kind === "hold")
  const replies = events.filter(
    (reply) =>
      (reply.kind === "yes" || reply.kind === "no") &&
      events.some(
        (ask) =>
          ask.kind === "ask" &&
          ask.at < reply.at &&
          name(ask) === name(reply) &&
          holds.some((hold) => hold.at <= ask.at && name(hold) === name(ask)),
      ),
  )
  const live = new Set<string>()
  for (const event of events) {
    if (event.kind === "retire") live.delete(event.rule)
    if (event.kind !== "save" && !(event.kind === "yes" && replies.includes(event))) continue
    const latestNo = replies.findLast((reply) => reply.kind === "no" && name(reply) === name(event))
    if (latestNo && event.at < latestNo.at) continue
    if (
      holds.some(
        (hold) =>
          event.at === hold.at &&
          (name(hold) === name(event) || overlaps(message, hold.quote ?? message, event.quote ?? message)),
      )
    )
      continue
    if (event.replace) live.delete("Wait")
    live.add(event.rule)
  }
  return [...live].sort().join(",")
}

export function randomSteps(seed: number) {
  let state = seed
  function pick(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 4294967296) * n)
  }
  const base = 100 + pick(5000)
  const send = base + 10 + pick(20)
  const ask = send + 20 + pick(10)
  const reply = ask + 20 + pick(10)
  const mode = seed % 10
  const quoted = pick(2) ? "check before merging" : "check before"
  const prefix = pick(7) === 0 ? "For this particular release, ".repeat(10) : ""
  const original = prefix + "For C, check before merging. Lint the file."
  const left: Step[] = [
    { kind: "hold", at: send, rule: "Check", quote: prefix + (pick(2) ? "For C, check" : "For C, check before") },
  ]
  if (mode === 1 || mode === 2) left.push({ kind: "retire", at: send + 2, rule: "Check#" })
  left.push({ kind: "ask", at: ask, rule: "Check" })
  if (mode !== 3 && mode !== 4)
    left.push({ kind: mode < 3 ? "yes" : "no", at: mode === 0 ? ask - 1 : reply, rule: "Check", replace: true })
  if (mode >= 3 && mode <= 6)
    left.push({ kind: "save", at: send, rule: mode === 4 ? "Verify" : "Check", quote: quoted, replace: mode === 5 })
  const right: Step[] = [{ kind: "save", at: send, rule: "Check", quote: quoted, replace: mode === 6 }]
  if (mode >= 7)
    right.push({ kind: "save", at: reply + (mode === 7 ? -1 : 1) * (1 + pick(9)), rule: "Check", replace: true })
  if (pick(2)) right.push({ kind: "retire", at: reply + 20, rule: "Check#" })
  const third: Step[] = [{ kind: "save", at: send, rule: "Lint", quote: "Lint the file" }]
  if (pick(2)) third.push({ kind: "retire", at: reply + 30, rule: "Check#" })
  if (pick(3) === 0) right.push(...right.slice(0, 1))
  if (pick(2)) third.push({ kind: "save", at: reply + 40, rule: "Review" })
  if (pick(3) === 0) third.push({ kind: "retire", at: reply + 50, rule: "Wait" })
  return { base, send, original, devices: seed % 3 ? [left, right, third] : [left, right] }
}
