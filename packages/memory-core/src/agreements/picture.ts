import { parseMemoryFile, renderMemoryFile } from "../memfs/frontmatter"
import { stampReceipt } from "../tools/claim-frontmatter"
import { parseAgreementEventLine, serializeAgreementEvents } from "./events"
import {
  AGREEMENT_MARKER,
  intakeId,
  releasedAgreementId,
  normalizeAgreementText,
  parseAgreementsLedger,
  serializeAgreementsLedger,
} from "./format"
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
  const ids = new Set<string>()
  const receipts = new Set<string>()
  const rows: { item: AgreementItem; raw: string }[] = []
  const other: string[] = []
  const prefix = broken?.replace(/\n$/, "").split("\n") ?? []
  if (broken) other.push(...prefix)
  const body = file?.body.slice(broken?.length ?? 0) ?? ""
  for (const [i, raw] of body.split("\n").entries()) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const marker = AGREEMENT_MARKER.exec(trimmed)?.[1]
    const receipt = parseAgreementEventLine(trimmed)
    if (marker) ids.add(marker)
    else if (receipt) receipts.add(receipt)
    else {
      const item = parseAgreementsLedger(trimmed, "physical").items[0]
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
  return { file, ids, receipts, rows, other, bad }
}

export function pictureDiagnostics(content: string) {
  return inspect(content).bad
}

// Only released rows need a suffix-specific id. A drawing already carries its log id.
// A marker can arrive before its creation, so keep that drawing pending until sync.
function identities(ops: readonly Op[], ids: ReadonlySet<string>) {
  const known = new Set<string>()
  const literal = new Set<string>()
  for (const op of ops) {
    if (!("id" in op) || !creation(op)) continue
    known.add(op.id)
    if (op.op === "seen" && intakeId(op.id, op.text) === op.id) literal.add(op.id)
  }
  function resolve({ id, text }: AgreementItem) {
    const candidate = intakeId(id, text)
    if (candidate === id || ids.has(candidate) || known.has(candidate)) return candidate
    if (known.has(id)) return literal.has(id) ? candidate : id
    return ids.has(id) && id !== releasedAgreementId(text) ? id : candidate
  }
  return { known, resolve }
}

export function waitingRows(picture: string | undefined, ops: readonly Op[]): AgreementItem[] {
  const { ids, rows } = inspect(picture)
  const { known, resolve } = identities(ops, ids)
  return rows.flatMap(({ item }) => {
    const id = resolve(item)
    return ids.has(id) && !known.has(id) ? [{ ...item, id }] : []
  })
}

export function takeOver(picture: string | undefined, ops: readonly Op[]): Op[] {
  const { ids, receipts, rows } = inspect(picture)
  const additions = new Map<string, Op>()
  if (ids.size === 0 && ops.every((op) => op.op === "source")) {
    for (const ev of receipts) additions.set(ev, { op: "used", ev })
  }
  const { known, resolve } = identities(ops, ids)
  const candidates = rows
    .map(({ item }) => ({ item, id: resolve(item) }))
    .filter(({ id }) => !ids.has(id) && !known.has(id))
  if (!candidates.length) return [...additions.values()]
  const { drops } = project(ops, { threshold: 1 })
  for (const { item, id } of candidates) {
    const { by, scope, text, since, last, n } = item
    const t = since ? Date.parse(since) : 0
    const drop = drops.get(normalizeAgreementText(text))
    if (by === "agent" && drop !== undefined && day(t) <= day(drop)) continue
    const seen: Op = { op: "seen", t, id, by, text, scope, n, ...(last && { last }) }
    additions.set(line(seen), seen)
    // A released rewording can carry an explicit id unrelated to the wording it now shows.
    if (id !== item.id && item.id !== releasedAgreementId(text)) {
      const binding: Op = { op: "released", id, prior: item.id }
      additions.set(line(binding), binding)
    }
  }
  return [...additions.values()]
}

export function draw(
  existing: string | undefined,
  ops: readonly Op[],
  events: readonly string[] = [],
  threshold = DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
  now = Date.now(),
): string {
  const { file, rows, ids, receipts, other } = inspect(existing)
  const { rules } = project(ops, { threshold })
  const live = [...rules.values()].filter((rule) => rule.state === "live" && !ended(rule, now))
  const { resolve } = identities(ops, ids)
  const pending = rows.filter(({ item }) => {
    const id = resolve(item)
    return ids.has(id) && !rules.has(id)
  })
  const newIds = new Set<string>()
  const additional = new Set(events)
  for (const op of ops) {
    if (op.op === "used") additional.add(op.ev)
    else if (op.op !== "source" && !ids.has(op.id)) newIds.add(op.id)
  }
  const body =
    serializeAgreementsLedger(live, [
      ...pending.map((row) => row.raw),
      ...other,
      ...[...newIds].sort().map((id) => "<!-- agreement-id: " + id + " -->"),
      ...serializeAgreementEvents([...additional].filter((key) => !receipts.has(key))),
    ]) + "\n"
  const header = file ? stampReceipt(file, file.frontmatter, body, undefined) : { description: AGREEMENTS_DESCRIPTION }
  return renderMemoryFile(header, body)
}

// Keep the current header and annotations. Collect markers from every image before considering a single row.
export function unionPictures(pictures: readonly (string | undefined)[]): string | undefined {
  const [current, ...others] = pictures.filter((picture): picture is string => !!picture).map(inspect)
  if (!current?.file) return
  const lines = [...current.rows.map((row) => row.raw), ...current.other]
  const present = new Set(lines)
  for (const picture of others) {
    const permanent = picture.other.filter(
      (raw) => AGREEMENT_MARKER.test(raw.trim()) || parseAgreementEventLine(raw.trim()),
    )
    for (const raw of [...picture.rows.map((row) => row.raw), ...permanent]) {
      if (present.has(raw)) continue
      present.add(raw)
      lines.push(raw)
    }
  }
  return renderMemoryFile(current.file.frontmatter, lines.join("\n") + "\n")
}

// Bind only to a matching creation. A standalone binding cannot establish a rule or claim a receipt.
export function releasedIds(ops: readonly Op[]) {
  const texts = new Map<string, string>()
  const ids = new Map<string, string>()
  for (const op of ops) {
    if (op.op !== "seen") continue
    const { id, text } = op
    texts.set(id, text)
    const prior = releasedAgreementId(text)
    ids.set(id, intakeId(prior, text) === id ? prior : id)
  }
  for (const op of ops) {
    if (op.op !== "released") continue
    const text = texts.get(op.id)
    if (text && intakeId(op.prior, text) === op.id) ids.set(op.id, op.prior)
  }
  return ids
}
