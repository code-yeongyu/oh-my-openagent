import type { Span } from "./proposal"
import { encode } from "./encode-operation"
import { agreementCount } from "./types"
import { createHash } from "node:crypto"
import type { RowFields } from "./row-fields"
import { normalizeAgreementRow, validDay } from "./format"
import type { AgreementAuthor, AgreementScope } from "./types"

export { AGREEMENTS_LOG_PATH } from "./types"

type Target = { readonly t: number; readonly id: string }
type Words = { readonly text: string; readonly scope: AgreementScope }
type Message = Target & { readonly key: string }

export type AgreementSpeaker = "person" | `person:${string}`
export function isPerson(value: unknown): value is AgreementSpeaker {
  return typeof value === "string" && (value === "person" || /^person:\S+$/u.test(value))
}

/** Open questions about a rule. Every device sees the same one in the log. Without a reason the list was full. */
const HOLD_REASONS = ["no_target", "unknown_speaker", "conflict", "missing_limit"] as const
export type HoldReason = (typeof HOLD_REASONS)[number]

export type RuleOp =
  | (Message & {
      readonly op: "source"
      readonly event?: "breach" | "propose"
      readonly speaker: AgreementSpeaker
      readonly quote?: string
      readonly span?: Span
      readonly receipts?: readonly string[]
    })
  | (Target & Words & { readonly op: "add" | "restore" })
  | (Target &
      Words & { readonly op: "retire"; readonly by: AgreementAuthor; readonly to?: string; readonly cause?: string })
  | (Target & { readonly op: "drop" | "ack"; readonly keys: readonly string[]; readonly shown: number })
  | (Message & Words & { readonly op: "new" | "again" })
  | (Message & { readonly op: "breach"; readonly base: number; readonly text?: string })
  | (Message & { readonly op: "propose"; readonly reason: string })
  | (Target & { readonly op: "evict"; readonly cause?: string; readonly keys: readonly string[] })
  | (Message & {
      readonly op: "refuse"
      readonly text: string
      readonly why?: HoldReason
      readonly target?: string
      readonly span?: Span
      readonly quote?: string
    })
  | (Message & {
      readonly op: "answer"
      readonly cause?: string
      readonly speaker: AgreementSpeaker
      readonly quote: string
      readonly result: "no" | "rule"
    })
  | (Target &
      Words & {
        readonly op: "seen"
        readonly by: AgreementAuthor
        readonly n: number
        readonly last?: string
        readonly over?: string
      })

export type Op =
  | RuleOp
  | { readonly op: "asked"; readonly at?: number; readonly day: string; readonly ids: readonly string[] }
  | { readonly op: "used"; readonly ev: string; readonly sent?: number }

export function recordedMessage(op: Op): op is Extract<RuleOp, { op: "new" | "again" | "breach" | "propose" }> {
  return op.op === "new" || op.op === "again" || op.op === "breach" || op.op === "propose"
}

export function messageKey(messageId: string, sent: number): string {
  return JSON.stringify([messageId, sent])
}

export function messageRuleId(text: string, key: string, row?: RowFields): string {
  return createHash("sha256")
    .update(JSON.stringify([normalizeAgreementRow(text, row), key]))
    .digest("hex")
    .slice(0, 10)
}

function bounded(op: Op): Op {
  if (op.op === "seen") return { ...op, n: agreementCount(op.n) }
  if (op.op === "ack" || op.op === "drop") return { ...op, shown: agreementCount(op.shown) }
  if (op.op === "breach") return { ...op, base: agreementCount(op.base) }
  return op
}

export function line(op: Op): string {
  return encode(bounded(op))
}

export function compareOps(a: RuleOp, b: RuleOp): number {
  if (a.t !== b.t) return a.t - b.t
  const left = line(a)
  const right = line(b)
  return left < right ? -1 : left > right ? 1 : 0
}

export function validTime(t: unknown): t is number {
  return typeof t === "number" && Number.isSafeInteger(t) && t >= -8_640_000_000_000_000 && t <= 253_402_300_799_999
}

function count(n: unknown): boolean {
  return typeof n === "number" && Number.isInteger(n) && n >= 0
}

function nonempty(s: unknown): boolean {
  return typeof s === "string" && s.trim().length > 0
}

function wording(s: unknown): boolean {
  return typeof s === "string" && nonempty(s) && !/[\r\n]|<!--|-->/.test(s)
}

function known(input: unknown): input is Op {
  if (!input || typeof input !== "object") return false
  const v = input as Record<string, unknown>
  const digest = (key: unknown) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key)
  if (v.op === "used") return digest(v.ev) && (v.sent === undefined || validTime(v.sent))
  const ruleId = (id: unknown) => typeof id === "string" && /^[0-9a-f]{10}$/.test(id)
  if (v.op === "asked")
    return (
      (v.at === undefined || validTime(v.at)) &&
      typeof v.day === "string" &&
      validDay(v.day) &&
      Array.isArray(v.ids) &&
      v.ids.length > 0 &&
      v.ids.length <= 3 &&
      v.ids.every(ruleId)
    )
  if (!validTime(v.t) || !ruleId(v.id)) return false
  if ((v.op === "retire" || v.op === "answer" || v.op === "evict") && v.cause !== undefined && !nonempty(v.cause))
    return false
  const words = () => wording(v.text) && (v.scope === "global" || v.scope === "project")
  const author = () => v.by === "agent" || v.by === "human"
  if ((v.op === "source" || v.op === "refuse") && v.span !== undefined) {
    const { span } = v
    if (
      !nonempty(v.quote) ||
      !Array.isArray(span) ||
      span.length < 2 ||
      !span.every(count) ||
      span[1] <= span[0] ||
      span.some((x, i) => i >= 2 && x <= span[i === 2 ? 0 : i - 1])
    )
      return false
  }
  switch (v.op) {
    case "source":
      if (v.event !== undefined && v.event !== "breach" && v.event !== "propose") return false
      if (v.receipts !== undefined && (!Array.isArray(v.receipts) || !v.receipts.every(digest))) return false
      return nonempty(v.key) && isPerson(v.speaker) && (v.quote === undefined || nonempty(v.quote))
    case "add":
    case "restore":
      return words()
    case "retire":
      return author() && words() && (v.to === undefined || ruleId(v.to))
    case "seen":
      return (
        author() &&
        words() &&
        (v.over === undefined || digest(v.over)) &&
        count(v.n) &&
        (v.last === undefined || (typeof v.last === "string" && validDay(v.last)))
      )
    case "drop":
    case "ack":
    case "evict":
      return (v.op === "evict" || count(v.shown)) && Array.isArray(v.keys) && v.keys.every(nonempty)
    case "new":
    case "again":
      return nonempty(v.key) && words()
    case "breach":
      return count(v.base) && nonempty(v.key) && (v.text === undefined || wording(v.text))
    case "refuse":
      return (
        nonempty(v.key) &&
        (v.target === undefined || (v.why === "conflict" && ruleId(v.target))) &&
        (v.quote === undefined || nonempty(v.quote)) &&
        wording(v.text) &&
        (v.why === undefined || HOLD_REASONS.some((why) => why === v.why))
      )
    case "answer":
      return nonempty(v.key) && isPerson(v.speaker) && nonempty(v.quote) && (v.result === "no" || v.result === "rule")
    case "propose":
      return nonempty(v.key) && nonempty(v.reason)
    default:
      return false
  }
}

export function parseLog(text: string): { ops: Op[]; bad: number[] } {
  const ops: Op[] = []
  const bad: number[] = []
  const found = new Set<string>()
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  for (const [index, physical] of lines.entries()) {
    const raw = physical.endsWith("\r") ? physical.slice(0, -1) : physical
    if (found.has(raw)) continue
    try {
      const value: unknown = JSON.parse(raw)
      if (known(value) && encode(value) === raw) {
        ops.push(bounded(value))
        found.add(raw)
        continue
      }
    } catch {
      bad.push(index + 1)
      continue
    }
    bad.push(index + 1)
  }
  return { ops, bad }
}

export function appendLog(text: string, additions: readonly Op[]): string {
  let result = text && !text.endsWith("\n") ? text + "\n" : text
  const present = new Set(result.split(/\r?\n/))
  for (const op of additions) {
    const raw = line(op)
    if (!known(op)) throw new TypeError("Invalid agreement operation")
    if (present.has(raw)) continue
    present.add(raw)
    result += raw + "\n"
  }
  return result
}
