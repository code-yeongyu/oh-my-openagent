import { randomBytes } from "node:crypto"
import { sourceEventKey } from "./events"
import { releasedAgreementId, normalizeAgreementText } from "./format"
import { canonicalInput, decode, encode, ended, validateNewText } from "./row-fields"
import { isPerson, messageKey, messageRuleId, validTime, type Op, type RuleOp } from "./ops"
import { releasedIds, waitingRows } from "./picture"
import { project, type Projection, type Row, type Rule } from "./project"
import { DEFAULT_AGREEMENTS_POLICY, type AgreementScope, type AgreementSourceEvent } from "./types"

type Words = { text: string; scope: AgreementScope }
export type AgreementCommand = ({ op: "add" } & Words) | { op: "restore" | "retire" | "drop" | "ack"; id: string }
export type AgreementMessage = { source: AgreementSourceEvent; sentAt?: number | string; speaker?: string } & (
  | ({ op: "instruction" } & Words)
  | { op: "breach"; id: string; text?: string }
  | { op: "propose"; id: string; reason: string }
)
export interface Decision {
  ops: readonly RuleOp[]
  outcome: RuleOp["op"] | "ignored" | "unknown-time"
  receipts?: readonly string[]
  intent?: { command: AgreementCommand; now: number } | { message: AgreementMessage; threshold: number; limit: number }
}

function rowTargets(view: Projection, id: string, allowRetired: boolean): Rule[] {
  const rows = [...view.rows, ...view.evicted, ...(allowRetired ? view.retired : [])]
  const row = rows.find((row) => row.ids.includes(id))
  return row?.ids.flatMap((key) => view.rules.get(key) ?? []) ?? []
}

function matches(view: Projection, text: string): Rule[] {
  const normalized = normalizeAgreementText(text)
  return [...view.rules.values()]
    .filter((rule) => rule.state !== "gone" && normalizeAgreementText(rule.text) === normalized)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}

function checkText(text: string | undefined) {
  if (text !== undefined) validateNewText(decode(text).text)
}

export function decideCommand(ops: readonly Op[], command: AgreementCommand, now: number): Decision {
  if (command.op === "add") {
    command = { ...command, text: canonicalInput(command.text) }
    checkText(command.text)
  }
  const view = project(ops, { threshold: DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold })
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
    return { intent: { command, now }, outcome: "add", ops: [{ ...command, id: randomBytes(5).toString("hex"), t }] }
  }
  const changes = targets.map<RuleOp>(({ id, by, text, scope, keys, seen }) => {
    const op = command.op
    if (op === "add") return { op: "restore", t, id, text: command.text, scope: command.scope }
    if (op === "retire") return { op, t, id, by, text, scope }
    if (op === "restore") return { op, t, id, text, scope }
    return { op, t, id, keys, seen }
  })
  return { intent: { command, now }, outcome: changes[0]?.op ?? "ignored", ops: changes }
}

function victim(view: Projection, touched: Set<string>, waiting: string[], now: number): Row | undefined {
  return view.rows
    .filter(
      (row) =>
        !ended(row, now) &&
        row.by === "agent" &&
        row.n === 0 &&
        !row.proposal &&
        !waiting.includes(normalizeAgreementText(row.text)) &&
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

function breachWording(text: string, stronger: string) {
  try {
    return encode({ ...decode(text), text: decode(stronger).text })
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    // An ambiguous suffix prevents only the optional rewording.
    return undefined
  }
}

export function decideMessage(
  ops: readonly Op[],
  message: AgreementMessage,
  { threshold, limit, now = Date.now() }: { threshold: number; limit: number; now?: number },
  picture?: string,
): Decision {
  if ("text" in message && message.text !== undefined) {
    message = { ...message, text: canonicalInput(message.text) }
    checkText(message.text)
  }
  const sent = message.sentAt ?? message.source.sentAt
  const t = typeof sent === "string" && /T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(sent) ? Date.parse(sent) : sent
  if (!validTime(t)) return { outcome: "unknown-time", ops: [] }
  const { source } = message
  const key = messageKey(source.messageId, t)
  const before = project(ops, { threshold })
  const used = new Set(ops.flatMap((op) => (op.op === "used" ? [op.ev] : [])))
  const priorIds = used.size ? releasedIds(ops) : undefined
  const migrated = (id: string) => {
    const prior = priorIds?.get(id)
    return prior !== undefined && used.has(sourceEventKey(prior, source))
  }
  const duplicate = (op: "refuse" | "breach" | "propose", id: string) =>
    ops.some((candidate) => "key" in candidate && candidate.op === op && candidate.key === key && candidate.id === id)
  const ignored: Decision = { outcome: "ignored", ops: [] }
  const changes: RuleOp[] = []
  if (message.op === "instruction") {
    const { text, scope } = message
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
      if (t < (before.drops.get(normalizeAgreementText(text)) ?? -Infinity)) return ignored
      const id = messageRuleId(text, key)
      changes.push({ op: "new", t, key, id, text, scope })
    } else
      for (const { id } of targets) {
        if (!migrated(id)) changes.push({ op: "again", t, key, id, text, scope })
      }
  } else
    for (const { id, text } of rowTargets(before, message.id, false)) {
      if (duplicate(message.op, id)) return ignored
      if (migrated(id)) continue
      if (message.op === "propose") changes.push({ op: "propose", t, key, id, reason: message.reason })
      else {
        const wording = message.text === undefined ? undefined : breachWording(text, message.text)
        changes.push({ op: "breach", t, key, id, ...(wording !== undefined && { text: wording }) })
      }
    }
  const first = changes[0]
  if (!first) return ignored
  const after = project([...ops, ...changes], { threshold })
  const receipts = new Set<string>()
  for (const { id } of changes) {
    const rule = after.rules.get(id)
    receipts.add(sourceEventKey(id, source))
    if (rule) receipts.add(sourceEventKey(releasedAgreementId(rule.text), source))
  }
  if (message.op === "instruction") {
    const waiting = waitingRows(picture, ops)
      .filter((row) => !ended(row, now))
      .map((item) => normalizeAgreementText(item.text))
    const size = (view: Projection) =>
      new Set([
        ...waiting,
        ...view.rows.filter((row) => !ended(row, now)).map((row) => normalizeAgreementText(row.text)),
      ]).size
    if (size(after) > limit && size(after) > size(before)) {
      const row = victim(after, new Set(changes.map((op) => op.id)), waiting, now)
      if (!row) {
        const { text } = message
        const id = messageRuleId(text, key)
        return {
          intent: { message, threshold, limit },
          outcome: "refuse",
          ops: duplicate("refuse", id) ? [] : [{ op: "refuse", t, key, id, text }],
        }
      }
      changes.push(...evict(ops, row, after, t))
    }
  }
  const { speaker } = message
  if (isPerson(speaker)) {
    for (const change of changes.slice()) {
      if (change.op === "new" || change.op === "again" || change.op === "breach")
        changes.push({ op: "source", t, key, id: change.id, speaker })
    }
  }
  return { intent: { message, threshold, limit }, outcome: first.op, ops: changes, receipts: [...receipts] }
}
