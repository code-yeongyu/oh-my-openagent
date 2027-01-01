import { parseMemoryFile, renderMemoryFile } from "../memfs/frontmatter"
import { stampReceipt } from "../tools/claim-frontmatter"
import { parseAgreementEventLine, serializeAgreementEvents } from "./events"
import { parseAgreementsLedger, serializeAgreementsLedger } from "./format"
import { currentHistory, sightingDigest, sighting, type Sighting } from "./sightings"
import { ended } from "./row-fields"
import { line, type Op } from "./ops"
import { creation, project } from "./project"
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
    if (receipt) {
      receipts.add(receipt)
      continue
    }
    const item = parseAgreementsLedger(trimmed).items[0]
    if (item) rows.push({ item, raw })
    else {
      const number = i + offset + prefix.length
      if (bad.at(-1) !== number) bad.push(number)
      other.push(raw)
    }
  }
  return { file, receipts, rows, other, bad }
}

export function pictureDiagnostics(content: string) {
  return inspect(content).bad
}

// Generated rows are not imported from the picture. A change in either
// direction would disappear on redraw, including a staged deletion.
export function stagedPictureEdit(index: string | undefined, head?: string, work?: string) {
  if (!index) return true
  const { bad, file, rows } = inspect(index)
  // A released writer replaces marked rows with unmarked rows. These
  // participate in intake by ID and do not represent a deletion.
  const incoming = new Set(rows.filter((row) => !row.item.log).map((row) => row.item.id))
  const committed = inspect(head).rows.filter((row) => row.item.log && !incoming.has(row.item.id))
  const staged = rows.filter((row) => row.item.log)
  if (committed.length !== staged.length || staged.some((row, i) => committed[i]?.raw !== row.raw)) return true
  if (bad.length) return true
  if (!file || index === work) return false
  const header = index.slice(0, index.length - file.body.length)
  return !head?.startsWith(header) && !work?.startsWith(header)
}

function pendingRows(rows: ReturnType<typeof inspect>["rows"], ops: readonly Op[]) {
  const known = new Set(currentHistory(ops).flatMap((op) => ("id" in op && creation(op) ? [op.id] : [])))
  return rows.filter(({ item }) => item.log && !known.has(item.id))
}

export function waitingRows(picture: string | undefined, ops: readonly Op[]): AgreementItem[] {
  return pendingRows(inspect(picture).rows, ops).map(({ item }) => item)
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
  const history = [...ops, ...corrections]
  const known = new Set<string>()
  const additions: Op[] = []
  for (const op of history) {
    if (op.op === "used") receipts.delete(op.ev)
    if (op.op === "seen") known.add(line({ ...op, over: undefined }))
  }
  for (const ev of receipts) additions.push({ op: "used", ev })
  for (const { item } of rows) {
    if (item.log) continue
    const next = sighting(item)
    const raw = line(next)
    if (known.has(raw)) continue
    known.add(raw)
    additions.push(next)
  }
  return currentHistory(history, additions).concat(corrections)
}

export function draw(
  existing: string | undefined,
  ops: readonly Op[],
  threshold = DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
  now = Date.now(),
): string {
  const { file, rows, other } = inspect(existing)
  const { rules } = project(ops, { threshold })
  const live = [...rules.values()].filter((rule) => rule.state === "live" && !ended(rule, now))
  const pending = rows.filter(({ item }) => item.log && !rules.has(item.id))
  const events = ops.flatMap((op) => (op.op === "used" ? [op.ev] : []))
  const body =
    serializeAgreementsLedger(
      live.map((row) => ({ ...row, log: row.literal ? "l" : "s" })),
      [...pending.map((row) => row.raw), ...other, ...serializeAgreementEvents(events)],
    ) + "\n"
  return renderPicture(file, body)
}

function renderPicture(file: ReturnType<typeof pictureFile> | undefined, body: string) {
  const header = file ? stampReceipt(file, file.frontmatter, body, undefined) : { description: AGREEMENTS_DESCRIPTION }
  return renderMemoryFile(header, body)
}

// With no new operations the committed rows are authoritative, including
// flags calculated with a threshold that background sync does not know.
export function settlePicture(committed: string, incoming: string | undefined, ops: readonly Op[]) {
  const prior = inspect(committed)
  const { file, rows, other } = inspect(incoming)
  const saved = new Set(prior.rows.map((row) => row.raw))
  const extra = pendingRows(rows, ops).filter(({ raw }) => !saved.has(raw))
  const events = new Set(prior.receipts)
  for (const op of ops) if (op.op === "used") events.add(op.ev)
  if (
    !extra.length &&
    events.size === prior.receipts.size &&
    JSON.stringify(other) === JSON.stringify(prior.other) &&
    JSON.stringify(file?.frontmatter) === JSON.stringify(prior.file?.frontmatter)
  )
    return committed
  const lines = [...prior.rows, ...extra].map((row) => row.raw)
  const body = [...lines, ...other, ...serializeAgreementEvents([...events])]
  return renderPicture(file, body.join("\n") + "\n")
}

// Keep the current header and annotations.
export function unionPictures(pictures: readonly (string | undefined)[]): string | undefined {
  const [current, ...others] = pictures.filter((picture): picture is string => !!picture).map(inspect)
  if (!current?.file) return
  const lines = [...current.rows.map((row) => row.raw), ...current.other]
  const present = new Set(lines)
  for (const picture of others) {
    for (const ev of picture.receipts) current.receipts.add(ev)
    for (const { raw } of picture.rows) {
      if (!present.has(raw)) lines.push(raw)
      present.add(raw)
    }
  }
  const body = [...lines, ...serializeAgreementEvents([...current.receipts])]
  return renderMemoryFile(current.file.frontmatter, body.join("\n") + "\n")
}
