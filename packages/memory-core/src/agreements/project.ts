import { currentHistory, estimateCount, latestSighting } from "./sightings"
import { normalizeAgreementText } from "./format"
import { decode, speakerId, withCreationFields } from "./row-fields"
import { compareOps, type Op, type RuleOp } from "./ops"
import type { AgreementItem } from "./types"

export type Refusal = Extract<RuleOp, { op: "refuse" }>
export interface Rule extends AgreementItem {
  readonly state: "live" | "retired" | "gone" | "evicted"
  readonly keys: readonly string[]
  readonly seen: number
  readonly clears: readonly string[]
  readonly proposal?: Extract<RuleOp, { op: "propose" }>
  readonly cause?: Extract<RuleOp, { op: "evict" }>
}

export interface Row extends AgreementItem {
  readonly ids: readonly string[]
  readonly proposal?: Rule["proposal"]
}

export interface Projection {
  readonly rules: ReadonlyMap<string, Rule>
  readonly rows: readonly Row[]
  readonly retired: readonly Row[]
  readonly evicted: readonly Row[]
  readonly refused: readonly Refusal[]
  readonly drops: ReadonlyMap<string, number>
}

export function day(t: number): string {
  return new Date(t).toISOString().slice(0, 10)
}

export function creation(op: Op): boolean {
  return op.op === "add" || op.op === "new" || op.op === "seen"
}

function reduceRule(history: RuleOp[], threshold: number, drops: Map<string, number>): Rule | undefined {
  history.sort(compareOps)
  const first = history.find((op) => op.op === "add" || op.op === "new" || op.op === "seen")
  if (!first || !("scope" in first)) return
  const { id } = first
  const own = history.find((o) => o.op === "new" || o.op === "add")
  const original = own && "scope" in own ? own.text : undefined
  const literal = original === undefined
  const sightings = history.filter((o) => o.op === "seen")
  const winner = literal ? latestSighting(sightings) : undefined
  const { keys, clears, n, seen } = estimateCount(history, sightings)
  let last = ""
  let drop: number | undefined
  let by: Rule["by"] = "agent"
  let state: Rule["state"] = "live"
  let text = winner?.text ?? original ?? first.text
  const wording = (words: string) => (literal ? words : (withCreationFields(text, words) ?? text))
  let scope = winner?.scope ?? first.scope
  let proposal: Rule["proposal"]
  let cause: Rule["cause"]
  for (const op of history) {
    const date =
      op.op === "seen" ? op.last : op.op === "new" || op.op === "again" || op.op === "breach" ? day(op.t) : undefined
    if (date && date > last) last = date
    if (op.op === "seen" && op !== winner) continue
    if (creation(op) || op.op === "restore" || op.op === "again") proposal = undefined
    if (op.op === "propose") proposal = op
    if (op.op === "drop") {
      state = "gone"
      by = "agent"
      drop = op.t
      cause = undefined
    } else if (op.op === "retire") {
      // A conversation may replace a rule it made, never one the person has taken over.
      if (op.to && by === "human") continue
      state = "retired"
      // A retirement made on the agent copy cannot demote a human rule received later.
      if (winner?.by !== "human" || by !== "human" || op.by === "human") {
        by = op.by
        text = wording(op.text)
        scope = op.scope
      }
      cause = undefined
    } else if (op.op === "add" || op.op === "restore" || (op.op === "seen" && op.by === "human")) {
      state = "live"
      by = "human"
      text = wording(op.text)
      scope = op.scope
      cause = undefined
    } else {
      if (op.op === "again") {
        state = "live"
        cause = undefined
      }
      if (by === "agent" && (state === "live" || state === "evicted")) {
        if (op.op === "again" || op.op === "new" || op.op === "seen") {
          text = wording(op.text)
          scope = op.scope
        }
        if (op.op === "breach" && op.text !== undefined) text = wording(op.text)
        if (op.op === "evict" && new Set(op.keys).isSupersetOf(new Set(keys))) {
          state = "evicted"
          cause = op
        }
      }
    }
  }
  // A merge can hide wording that was visible on the device where the person dropped it.
  if (drop !== undefined)
    for (const op of history) {
      if (!("text" in op) || op.text === undefined) continue
      for (const value of [op.text, wording(op.text)]) {
        const normalized = normalizeAgreementText(value, literal)
        drops.set(normalized, Math.max(drop, drops.get(normalized) ?? -Infinity))
      }
    }
  return {
    id,
    ...(literal && { literal: true }),
    text,
    scope,
    by,
    state,
    n,
    since: day(first.t),
    ...(last && { last }),
    status: state === "live" && n >= threshold ? "needs-human" : "active",
    keys,
    seen,
    clears,
    ...(state === "live" && proposal && { proposal }),
    ...(cause && { cause }),
  }
}

function order(a: AgreementItem, b: AgreementItem): number {
  return Number(a.by === "agent") - Number(b.by === "agent") || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function show(rules: Rule[]): Row[] {
  const groups = new Map<string, Row & { ids: string[] }>()
  for (const rule of rules.sort(order)) {
    const { id, text, scope, by, since, last, n, status, proposal, literal } = rule
    const key = normalizeAgreementText(text, literal)
    const row = groups.get(key)
    if (!row) {
      groups.set(key, { id, text, scope, by, since, last, n, status, proposal, literal, ids: [id] })
      continue
    }
    row.ids.push(id)
    groups.set(key, {
      ...row,
      ids: row.ids,
      n: Math.max(row.n, n),
      since: since && since < (row.since ?? "") ? since : row.since,
      last: last && last > (row.last ?? "") ? last : row.last,
      status: status === "needs-human" ? status : row.status,
      proposal: proposal && (!row.proposal || compareOps(proposal, row.proposal) > 0) ? proposal : row.proposal,
    })
  }
  return [...groups.values()]
}

/** An answer may add the missing subject, so only the words and whose rule it is count. */
function questionWords(row: string): string {
  const { text, from } = decode(row)
  return JSON.stringify([normalizeAgreementText(text, true), from && speakerId(from)])
}

export function project(ops: readonly Op[], { threshold }: { threshold: number }): Projection {
  const histories = new Map<string, RuleOp[]>()
  const refused = new Map<string, Refusal>()
  const admitted = new Set<string>()
  const repeated = new Set<string>()
  for (const op of currentHistory(ops)) {
    if (op.op === "used" || op.op === "source") continue
    if (op.op === "refuse") {
      const prior = refused.get(op.id)
      // Supplying the missing subject can reveal a conflict on the very same proposal.
      const priority = Number(op.why === "conflict") - Number(prior?.why === "conflict")
      if (!prior || (priority || compareOps(op, prior)) > 0) refused.set(op.id, op)
    }
    if (op.op === "new") admitted.add(op.id)
    if (op.op === "again") repeated.add(JSON.stringify([op.key, normalizeAgreementText(op.text)]))
    const history = histories.get(op.id)
    if (history) history.push(op)
    else histories.set(op.id, [op])
  }
  const answered = new Map<string, number>()
  for (const op of ops) {
    if (op.op !== "add" && op.op !== "new" && op.op !== "restore") continue
    const words = questionWords(op.text)
    answered.set(words, Math.max(op.t, answered.get(words) ?? -Infinity))
  }
  const drops = new Map<string, number>()
  const rules = new Map<string, Rule>()
  for (const [id, history] of histories) {
    const rule = reduceRule(history, threshold, drops)
    if (rule) rules.set(id, rule)
  }
  // Open breaches follow a rule to the one that replaced it, also those another device recorded meanwhile.
  const links = ops.flatMap((op) => (op.op === "retire" && op.to ? [{ ...op, to: op.to }] : [])).sort(compareOps)
  for (const { id, to } of links) {
    const next = histories.get(to)
    const old = histories.get(id) ?? []
    if (rules.get(id)?.state !== "retired" || !next || id === to) continue
    const cleared = new Set(old.flatMap((op) => (op.op === "ack" || op.op === "drop" ? op.keys : [])))
    const open = old.flatMap((op): RuleOp[] =>
      op.op === "breach" && !cleared.has(op.key) ? [{ op: "breach", t: op.t, key: op.key, id: to, base: 0 }] : [],
    )
    if (!open.length) continue
    const history = [...next, ...open]
    histories.set(to, history)
    const rule = reduceRule(history, threshold, drops)
    if (rule) rules.set(to, rule)
  }
  const rows = (state: Rule["state"]) => show([...rules.values()].filter((rule) => rule.state === state))
  return {
    rules,
    drops,
    rows: rows("live"),
    retired: rows("retired"),
    evicted: rows("evicted"),
    refused: [...refused.values()]
      .filter((op) => !admitted.has(op.id) && !repeated.has(JSON.stringify([op.key, normalizeAgreementText(op.text)])))
      .filter((op) => !op.why || (answered.get(questionWords(op.text)) ?? -Infinity) < op.t)
      .sort(compareOps),
  }
}

export { episodes, type Episode } from "./episodes"
