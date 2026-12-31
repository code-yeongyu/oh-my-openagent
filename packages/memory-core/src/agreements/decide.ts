import { randomBytes } from "node:crypto"
import { sourceEventKey } from "./events"
import { agreementId, normalizeAgreementText } from "./format"
import { messageKey, messageRuleId, validTime, type Op, type RuleOp } from "./ops"
import { waitingRows } from "./picture"
import { project, type Projection, type Row, type Rule } from "./project"
import { DEFAULT_AGREEMENTS_POLICY, type AgreementScope, type AgreementSourceEvent } from "./types"

type Words = { text: string; scope: AgreementScope }
export type AgreementCommand = ({ op: "add" } & Words) | { op: "restore" | "retire" | "drop" | "ack"; id: string }
export type AgreementMessage = { source: AgreementSourceEvent; sentAt?: number | string } & (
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
  if (text && /<!--|-->/.test(text)) throw new TypeError("Agreement text cannot contain HTML comment markers.")
}

export function decideCommand(ops: readonly Op[], command: AgreementCommand, now: number): Decision {
  if (command.op === "add") checkText(command.text)
  const view = project(ops, { threshold: DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold })
  let t = now
  for (const op of ops) if ("t" in op) t = Math.max(t, op.t + 1)
  if (!validTime(t))
    throw new RangeError("Invalid agreement clock. No later millisecond is available through year 9999.")
  const targets = command.op === "add" ? matches(view, command.text) : rowTargets(view, command.id, true)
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

function victim(view: Projection, touched: Set<string>, waiting: string[]): Row | undefined {
  return view.rows
    .filter(
      (row) =>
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
    for (const op of ops) if ("id" in op && op.id === id) t = Math.max(t, op.t + 1)
    return { op: "evict", t, id, keys: view.rules.get(id)?.keys ?? [] }
  })
}

export function decideMessage(
  ops: readonly Op[],
  message: AgreementMessage,
  { threshold, limit }: { threshold: number; limit: number },
  picture?: string,
): Decision {
  if ("text" in message) checkText(message.text)
  const sent = message.sentAt ?? message.source.sentAt
  const t = typeof sent === "string" && /T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(sent) ? Date.parse(sent) : sent
  if (!validTime(t)) return { outcome: "unknown-time", ops: [] }
  const { source } = message
  const key = messageKey(source.messageId, t)
  const before = project(ops, { threshold })
  const used = new Set(ops.flatMap((op) => (op.op === "used" ? [op.ev] : [])))
  const migrated = (id: string) =>
    used.size > 0 &&
    used.has(sourceEventKey(id, source)) &&
    ops.some((candidate) => candidate.op === "seen" && candidate.id === id)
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
    for (const { id } of rowTargets(before, message.id, false)) {
      if (duplicate(message.op, id)) return ignored
      if (migrated(id)) continue
      if (message.op === "propose") changes.push({ op: "propose", t, key, id, reason: message.reason })
      else changes.push({ op: "breach", t, key, id, ...(message.text !== undefined && { text: message.text }) })
    }
  const first = changes[0]
  if (!first) return ignored
  const after = project([...ops, ...changes], { threshold })
  const receipts = new Set<string>()
  for (const { id } of changes) {
    const rule = after.rules.get(id)
    receipts.add(sourceEventKey(id, source))
    if (rule) receipts.add(sourceEventKey(agreementId(rule.text), source))
  }
  if (message.op === "instruction") {
    const waiting = waitingRows(picture, ops).map((item) => normalizeAgreementText(item.text))
    const size = (view: Projection) =>
      new Set([...waiting, ...view.rows.map((row) => normalizeAgreementText(row.text))]).size
    if (size(after) > limit && size(after) > size(before)) {
      const row = victim(after, new Set(changes.map((op) => op.id)), waiting)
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
  return { intent: { message, threshold, limit }, outcome: first.op, ops: changes, receipts: [...receipts] }
}
