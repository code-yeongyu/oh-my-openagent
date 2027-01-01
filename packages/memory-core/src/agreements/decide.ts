import type { Span } from "./proposal"
import { randomBytes } from "node:crypto"
import { sourceEventKey } from "./events"
import { releasedAgreementId, normalizeAgreementText } from "./format"
import { canonicalInput, decode, ended, validateNewText, withCreationFields } from "./row-fields"
import { isPerson, messageKey, messageRuleId, recordedMessage, validTime, type Op, type RuleOp } from "./ops"
import { waitingRows } from "./picture"
import { project, type Projection, type Row, type Rule } from "./project"
import { cause, effectiveLog } from "./effective-log"
import { clearTime } from "./sightings"
import { redactSecretLikeMaterial } from "../sync/redact"
import { DEFAULT_AGREEMENTS_POLICY, type AgreementScope, type AgreementSourceEvent } from "./types"

type Words = { text: string; scope: AgreementScope }
export type AgreementCommand = ({ op: "add" } & Words) | { op: "restore" | "retire" | "drop" | "ack"; id: string }
export type AgreementAct =
  | ({ op: "instruction" } & Words)
  | { op: "breach"; id: string; text?: string }
  | { op: "propose"; id: string; reason: string }
export type AgreementMessage = {
  source: AgreementSourceEvent
  sentAt?: number | string
  speaker?: string
  quote?: string
  span?: Span
} & AgreementAct
export interface Decision<T extends Op = Op> {
  ops: readonly T[]
  outcome: RuleOp["op"] | "ignored" | "unknown-time"
}

function rowTargets(view: Projection, id: string, allowRetired: boolean): Rule[] {
  const rows = [...view.rows, ...view.evicted, ...(allowRetired ? view.retired : [])]
  const row = rows.find((row) => row.ids.includes(id))
  return row?.ids.flatMap((key) => view.rules.get(key) ?? []) ?? []
}

function matches(view: Projection, text: string): Rule[] {
  const normalized = normalizeAgreementText(text)
  return [...view.rules.values()]
    .filter((rule) => rule.state !== "gone" && normalizeAgreementText(rule.text, rule.literal) === normalized)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}

function checkedInput(value: string) {
  const text = canonicalInput(value)
  validateNewText(decode(text).text)
  return text
}

export function decideCommand(ops: readonly Op[], command: AgreementCommand, now: number): Decision<RuleOp> {
  if (command.op === "add") command = { ...command, text: checkedInput(command.text) }
  const log = effectiveLog(ops)
  const view = project(log, { threshold: DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold })
  ops = log.ops
  let t = now
  for (const op of ops) if ("t" in op && op.op !== "source") t = Math.max(t, op.t + 1)
  if (!validTime(t))
    throw new RangeError("Invalid agreement clock. No later millisecond is available through year 9999.")
  const targets = command.op === "add" ? matches(view, command.text) : rowTargets(view, command.id, true)
  if (
    (command.op === "add" && ended(command, now)) ||
    (command.op === "restore" && targets.some((row) => ended(row, now)))
  )
    throw new Error("This agreement has ended. Add it with a new end or without one.")
  if (command.op === "add" && targets.length === 0) {
    if (decode(command.text).from) throw new Error("A rule you add is yours. Leave out who said it.")
    return { outcome: "add", ops: [{ ...command, id: randomBytes(5).toString("hex"), t }] }
  }
  const changes = targets.map<RuleOp>(({ id, by, text, scope, keys, n, seen }) => {
    const op = command.op
    if (op === "add") return { op: "restore", t, id, text: command.text, scope: command.scope }
    if (op === "retire") return { op, t, id, by, text, scope }
    if (op === "restore") return { op, t, id, text, scope }
    const rows = ops.filter((o) => o.op === "seen").filter((row) => row.id === id)
    return { op, t: clearTime(t, rows), id, keys, shown: Math.max(n, seen) }
  })
  return { outcome: changes[0]?.op ?? "ignored", ops: changes }
}

function victim(view: Projection, touched: Set<string>, waiting: string[], now: number): Row | undefined {
  return view.rows
    .filter(
      (row) =>
        !ended(row, now) &&
        row.by === "agent" &&
        row.n === 0 &&
        !row.proposal &&
        !waiting.includes(normalizeAgreementText(row.text, row.literal)) &&
        row.ids.every((id) => !touched.has(id)),
    )
    .sort((a, b) => (a.last ?? "").localeCompare(b.last ?? "") || a.id.localeCompare(b.id))[0]
}

function evict(ops: readonly Op[], row: Row, view: Projection, sent: number): RuleOp[] {
  return row.ids.map((id) => {
    let t = sent
    for (const op of ops) if ("t" in op && op.op !== "source" && op.id === id) t = Math.max(t, op.t + 1)
    return { op: "evict", t, id, keys: view.rules.get(id)?.keys ?? [] }
  })
}

export function decideMessage(
  ops: readonly Op[],
  message: AgreementMessage,
  { threshold, limit, now = Date.now() }: { threshold: number; limit: number; now?: number },
  picture?: string,
): Decision {
  if ("text" in message && message.text !== undefined) message = { ...message, text: checkedInput(message.text) }
  const sent = message.sentAt ?? message.source.sentAt
  const t = typeof sent === "string" && /T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(sent) ? Date.parse(sent) : sent
  if (!validTime(t)) return { outcome: "unknown-time", ops: [] }
  const { source } = message
  const key = messageKey(source.messageId, t)
  const raw = ops
  const log = effectiveLog(raw)
  const before = project(log, { threshold })
  ops = log.ops
  const usedOnLiteral = ({ id, literal }: Rule) => {
    if (!literal) return false
    const ev = sourceEventKey(id, source)
    return (
      ops.some((o) => o.op === "used" && o.ev === ev) &&
      !ops.some((o) => recordedMessage(o) && o.id === id && o.key === key)
    )
  }
  const duplicate = (op: "breach" | "propose", id: string) =>
    ops.some((candidate) => "key" in candidate && candidate.op === op && candidate.key === key && candidate.id === id)
  const ignored: Decision = { outcome: "ignored", ops: [] }
  const changes: RuleOp[] = []
  if (message.op === "instruction") {
    const { text, scope } = message
    if (log.held({ key, text, t, span: message.span })) return ignored
    const normalized = normalizeAgreementText(text)
    if (
      ops.some(
        (op) =>
          (op.op === "new" || op.op === "again") && op.key === key && normalizeAgreementText(op.text) === normalized,
      )
    )
      return ignored
    const targets = matches(before, text)
    if (targets.length === 0) {
      if (t < (before.drops.get(normalized) ?? -Infinity)) return ignored
      const id = messageRuleId(text, key)
      changes.push({ op: "new", t, key, id, text, scope })
    } else
      for (const rule of targets) {
        if (!usedOnLiteral(rule)) changes.push({ op: "again", t, key, id: rule.id, text, scope })
      }
  } else
    for (const rule of rowTargets(before, message.id, false)) {
      const { id } = rule
      if (duplicate(message.op, id)) return ignored
      if (usedOnLiteral(rule)) continue
      if (message.op === "propose") changes.push({ op: "propose", t, key, id, reason: message.reason })
      else {
        const words = message.text
        const wording = words && (rule.literal ? decode(words).text : withCreationFields(rule.text, words))
        changes.push({ op: "breach", t, key, id, base: rule.seen, ...(wording !== undefined && { text: wording }) })
      }
    }
  const first = changes[0]
  if (!first) return ignored
  const after = project({ ...log, ops: [...ops, ...changes] }, { threshold })
  if (message.op === "instruction") {
    const overflow = capacityChanges(
      raw,
      before,
      after,
      { text: message.text, id: first.id, t, key },
      { limit, now, picture, touched: new Set(changes.map((o) => o.id)), linked: !!message.span },
    )
    if (overflow?.outcome === "refuse") return overflow
    if (overflow) changes.push(...overflow.ops)
  }
  const { speaker } = message
  const words = message.quote && redactSecretLikeMaterial(message.quote)
  const quote = words && Array.from(words).slice(0, 240).join("")
  const span = message.span
  const receipts = new Map<string, number | undefined>()
  for (const change of changes.filter(recordedMessage)) {
    const { id } = change
    const direct = sourceEventKey(id, source)
    receipts.set(direct, t)
    const events = [direct]
    const rule = after.rules.get(id)
    if (rule) {
      const alias = sourceEventKey(releasedAgreementId(rule.text), source)
      events.push(alias)
      if (!receipts.has(alias)) receipts.set(alias, undefined)
    }
    if (!isPerson(speaker)) continue
    const event = span && (change.op === "breach" || change.op === "propose") ? change.op : undefined
    const evidence = span && quote ? ({ span, receipts: events, event } as const) : {}
    changes.push({ op: "source", t, key, id, speaker, ...(quote && { quote }), ...evidence })
  }
  const used = Array.from(receipts, ([ev, sent]): Op => ({ op: "used", ev, sent }))
  return { outcome: first.op, ops: [...changes, ...used] }
}

function capacityChanges(
  raw: readonly Op[],
  before: Projection,
  after: Projection,
  { text, id: firstId, t, key }: { text: string; id: string; t: number; key: string },
  {
    limit,
    now,
    picture,
    touched,
    linked,
  }: { limit: number; now: number; picture: string | undefined; touched: Set<string>; linked: boolean },
): Decision<RuleOp> | undefined {
  const waiting = waitingRows(picture, raw)
    .filter((row) => !ended(row, now))
    .map((item) => normalizeAgreementText(item.text, item.literal))
  const size = (view: Projection) =>
    new Set([
      ...waiting,
      ...view.rows.filter((row) => !ended(row, now)).map((row) => normalizeAgreementText(row.text, row.literal)),
    ]).size
  if (size(after) > limit && size(after) > size(before)) {
    const { from } = decode(text)
    // Somebody else's rule never pushes out one of the owner's.
    const rows = after.rows.filter((row) => from === undefined || (!row.literal && decode(row.text).from !== undefined))
    const row = victim({ ...after, rows }, touched, waiting, now)
    const { ops } = effectiveLog(raw)
    if (!row) {
      const id = messageRuleId(text, key)
      return {
        outcome: "refuse",
        ops: ops.some((o) => o.op === "refuse" && o.id === id && o.key === key)
          ? []
          : [{ op: "refuse", t, key, id, text }],
      }
    }
    return {
      outcome: "evict",
      ops: evict(ops, row, after, t).map((o) => (linked ? { ...o, cause: cause(firstId, key) } : o)),
    }
  }
}
