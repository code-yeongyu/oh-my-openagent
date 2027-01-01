import { renderMemoryFile } from "../memfs/frontmatter"
import { AGREEMENTS_DESCRIPTION } from "./types"
import { decideCommand, decideMessage } from "./decide"
import { episodes, groupNotices, type Episode } from "./episodes"
import { serializeAgreementEvents, sourceEventKey } from "./events"
import {
  agreementId,
  normalizeAgreementRow,
  normalizeAgreementText,
  parseAgreementsLedger,
  serializeAgreementsLedger,
} from "./format"
import { line, messageKey, parseLog, type Op, type RuleOp } from "./ops"
import { draw, takeOver, unionPictures } from "./picture"
import { project, type Row } from "./project"
import type { calculate, Operation, PictureRow, Request, RuleOperation } from "./history-reference.test-support"

export type Rule = Pick<
  ReturnType<typeof calculate>["rules"][number],
  "id" | "by" | "text" | "scope" | "state" | "eviction" | "n" | "last" | "since" | "flag" | "proposal"
>
export type Picture = { rows: PictureRow[]; markers: string[]; events: string[] }
type Message = Extract<Request, { message: string }>
type Command = Extract<Request, { clock: number }>
export type Adapter = ReturnType<typeof loadAdapter>

export const representations = [
  "3.2 normalizeAgreementText",
  "3.3 messageKey and seeded nonce in place of the random add ID",
  "3.1 line excludes LF, also in episode keys",
  "3.4 gone has no specified text or scope",
  "3.9 agreementId, sourceEventKey and released picture syntax",
  "3.12 needs-human means flagged, refusal key is the bare ID",
]

function source(m: Message) {
  return { sessionId: m.session ?? "history", messageId: m.message }
}
function operation(o: RuleOp): RuleOperation {
  if (o.op === "answer") throw new Error("Unexpected answer in a C4 history")
  return "keys" in o ? { ...o, keys: [...o.keys] } : o
}
function convert(ops: readonly Op[]): Operation[] {
  return ops.map((o) => {
    if (o.op === "asked") throw new Error("Unexpected question delivery in a C4 history")
    return o.op === "used" ? o : operation(o)
  })
}
function item(r: PictureRow) {
  const { id, by, scope, text, n, last } = r
  const since = r.since ?? ""
  return { id, by, scope, text, n, since, last }
}
function rows(items: readonly Row[], state: string) {
  return items.map((r) => ({ ...item(r), state, ids: [...r.ids].sort(), flag: r.status === "needs-human" }))
}
function token(e: Episode) {
  if (e.kind === "refusal") return "refuse:" + e.key
  if (e.kind !== "flag") return e.key + "\n"
  const [id, resets]: [string, string[]] = JSON.parse(e.key)
  return JSON.stringify([id, resets.map((s) => s + "\n").sort()])
}

export function loadAdapter() {
  return {
    format: {
      normalize: normalizeAgreementText,
      digestText: normalizeAgreementRow,
      key: (m: Message, t: number) => messageKey(m.message, t),
      event: (id: string, m: Message) => sourceEventKey(id, source(m)),
      releasedId: agreementId,
    },
    parseLog(text: string) {
      const { ops, bad } = parseLog(text)
      return { ops: convert(ops), bad }
    },
    line: (o: Operation) => line(o) + "\n",
    project(ops: Operation[], options: { threshold: number }) {
      const p = project(ops, options)
      const rules: Rule[] = Array.from(p.rules.values(), (r) => ({
        ...item(r),
        state: r.state,
        flag: r.status === "needs-human",
        proposal: r.proposal,
        eviction: r.cause && { ...r.cause, keys: [...r.cause.keys] },
      }))
      return {
        rules,
        rows: rows(p.rows, "live"),
        retired: rows(p.retired, "retired"),
        evicted: rows(p.evicted, "evicted"),
        refused: [...p.refused],
        native: p,
      }
    },
    notices(p: ReturnType<typeof project>, record: Set<string>) {
      return groupNotices(episodes(p).filter((e) => !record.has(token(e)))).map((group) =>
        group.map((e) => ({
          kind: e.kind,
          id: e.rule.id,
          text: e.rule.text,
          token: token(e),
        })),
      )
    },
    decideCommand(ops: Operation[], cmd: Command, now: number) {
      const command = cmd.op === "add" ? { op: cmd.op, text: cmd.text, scope: cmd.scope } : { op: cmd.op, id: cmd.id }
      const result = decideCommand(ops, command, now)
      return result.ops.map((o) => {
        if (o.op !== "add" || cmd.op !== "add" || !cmd.nonce) return operation(o)
        if (!/^[0-9a-f]{10}$/.test(o.id) || ops.some((p) => p.op !== "used" && p.id === o.id))
          throw new Error("Invalid add ID")
        return { ...o, id: cmd.nonce }
      })
    },
    decideMessage(ops: Operation[], m: Message, options: { threshold: number; limit: number }, picture: string) {
      const result = decideMessage(ops, { ...m, source: source(m), sentAt: m.sent }, options, picture)
      return convert(result.ops)
    },
    draw,
    unionPictures,
    takeOver: (picture: string, ops: Operation[]) => convert(takeOver(picture, ops)),
    readPicture(text: string) {
      const p = parseAgreementsLedger(text)
      const markers = p.items.flatMap((r) => (r.log ? [r.id] : []))
      return {
        rows: p.items.map(item),
        markers,
        events: [...p.receipts],
        flags: p.items
          .filter((r) => r.status === "needs-human")
          .map((r) => r.id)
          .sort(),
      }
    },
    pictureLines(p: Picture) {
      return renderMemoryFile(
        { description: AGREEMENTS_DESCRIPTION },
        serializeAgreementsLedger(
          p.rows.map((r) => ({ ...r, status: "active" })),
          serializeAgreementEvents(p.events),
        ),
      )
    },
  }
}
