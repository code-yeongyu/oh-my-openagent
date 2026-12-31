import { parseMemoryFile, renderMemoryFile } from "../memfs/frontmatter"
import { stampReceipt } from "../tools/claim-frontmatter"
import { parseAgreementEventLine, serializeAgreementEvents } from "./events"
import { normalizeAgreementText, parseAgreementsLedger, serializeAgreementsLedger } from "./format"
import { sightingDigest, sighting, type Sighting } from "./sightings"
import { ended } from "./row-fields"
import { line, type Op } from "./ops"
import { creation, day, project } from "./project"
import { AGREEMENTS_DESCRIPTION, DEFAULT_AGREEMENTS_POLICY, type AgreementItem } from "./types"

export function pictureFile(content: string) {
  try {
    const file = parseMemoryFile(content)
    renderMemoryFile(file.frontmatter, "")
    return { ...file, damaged: false }
  } catch {
    return { frontmatter: { description: AGREEMENTS_DESCRIPTION }, body: content, damaged: true }
  }
}

function inspect(content?: string) {
  const file = content ? pictureFile(content) : undefined
  const offset = file && content ? content.slice(0, content.length - file.body.length).split("\n").length : 1
  const bad: number[] = file?.damaged ? [1] : []
  const broken = file?.damaged ? /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(file.body)?.[0] : undefined
  const receipts = new Set<string>()
  const rows: { item: AgreementItem; raw: string }[] = []
  const other: string[] = []
  const prefix = broken?.replace(/\n$/, "").split("\n") ?? []
  if (broken) other.push(...prefix)
  const body = file?.body.slice(broken?.length ?? 0) ?? ""
  for (const [i, raw] of body.split("\n").entries()) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const receipt = parseAgreementEventLine(trimmed)
    if (receipt) receipts.add(receipt)
    else {
      const item = parseAgreementsLedger(trimmed).items[0]
      if (item) rows.push({ item, raw })
      else {
        const number = i + offset + prefix.length
        if (bad.at(-1) !== number) bad.push(number)
        other.push(raw)
      }
      continue
    }
    other.push(raw)
  }
  return { file, receipts, rows, other, bad }
}

export function pictureDiagnostics(content: string) {
  return inspect(content).bad
}

export function waitingRows(picture: string | undefined, ops: readonly Op[]): AgreementItem[] {
  const { rows } = inspect(picture)
  const known = new Set(ops.flatMap((op) => ("id" in op && creation(op) ? [op.id] : [])))
  return rows.flatMap(({ item }) => (item.log && !known.has(item.id) ? [item] : []))
}

export function corrections(pre?: string, post?: string): Sighting[] {
  const priorRows = new Map(inspect(pre).rows.map(({ item }) => [item.id, item]))
  return inspect(post).rows.flatMap(({ item }) => {
    const prior = priorRows.get(item.id)
    if (!prior || item.log || prior.text === item.text) return []
    return [{ ...sighting(item), over: sightingDigest(sighting(prior)) }]
  })
}

export function takeOver(picture: string | undefined, ops: readonly Op[], corrections: readonly Sighting[] = []): Op[] {
  const { receipts, rows } = inspect(picture)
  const replaced = new Set<string>()
  const known = new Set<string>()
  const additions: Op[] = []
  for (const op of [...ops, ...corrections]) {
    if (op.op === "used") receipts.delete(op.ev)
    if ("events" in op) for (const ev of op.events ?? []) receipts.delete(ev)
    if (op.op === "seen") {
      if (op.over) replaced.add(op.over)
      known.add(line({ ...op, over: undefined }))
    }
  }
  for (const ev of receipts) additions.push({ op: "used", ev })
  const drops = ops.some((o) => o.op === "drop") ? project(ops, { threshold: 1 }).drops : undefined
  for (const { item } of rows) {
    if (item.log) continue
    const next = sighting(item)
    const raw = line(next)
    if (known.has(raw) || (replaced.size && replaced.has(sightingDigest(next)))) continue
    const drop = drops?.get(normalizeAgreementText(item.text, true))
    if (item.by === "agent" && drop !== undefined && (item.last ?? day(next.t)) <= day(drop)) continue
    known.add(raw)
    additions.push(next)
  }
  return additions.concat(corrections)
}

export function draw(
  existing: string | undefined,
  ops: readonly Op[],
  events: readonly string[] = [],
  threshold = DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
  now = Date.now(),
): string {
  const { file, rows, receipts, other } = inspect(existing)
  const { rules } = project(ops, { threshold })
  const live = [...rules.values()].filter((rule) => rule.state === "live" && !ended(rule, now))
  const pending = rows.filter(({ item }) => item.log && !rules.has(item.id))
  const additional = new Set(events)
  for (const op of ops) {
    if (op.op === "used") additional.add(op.ev)
    if ("events" in op) for (const ev of op.events ?? []) additional.add(ev)
  }
  const body =
    serializeAgreementsLedger(
      live.map((row) => ({ ...row, log: row.literal ? "l" : "s" })),
      [
        ...pending.map((row) => row.raw),
        ...other,
        ...serializeAgreementEvents([...additional].filter((key) => !receipts.has(key))),
      ],
    ) + "\n"
  const header = file ? stampReceipt(file, file.frontmatter, body, undefined) : { description: AGREEMENTS_DESCRIPTION }
  return renderMemoryFile(header, body)
}

// Keep the current header and annotations.
export function unionPictures(pictures: readonly (string | undefined)[]): string | undefined {
  const [current, ...others] = pictures.filter((picture): picture is string => !!picture).map(inspect)
  if (!current?.file) return
  const lines = [...current.rows.map((row) => row.raw), ...current.other]
  const present = new Set(lines)
  for (const picture of others) {
    const permanent = picture.other.filter((raw) => parseAgreementEventLine(raw.trim()))
    for (const raw of [...picture.rows.map((row) => row.raw), ...permanent]) {
      if (present.has(raw)) continue
      present.add(raw)
      lines.push(raw)
    }
  }
  return renderMemoryFile(current.file.frontmatter, lines.join("\n") + "\n")
}
