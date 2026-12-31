import { parseMemoryFile, renderMemoryFile } from "../memfs/frontmatter"
import { stampReceipt } from "../tools/claim-frontmatter"
import { parseAgreementEventLine, serializeAgreementEvents } from "./events"
import { AGREEMENT_MARKER, normalizeAgreementText, parseAgreementsLedger, serializeAgreementsLedger } from "./format"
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
  return { file, ids, receipts, rows, other, bad }
}

export function pictureDiagnostics(content: string) {
  return inspect(content).bad
}

export function waitingRows(picture: string | undefined, ops: readonly Op[]): AgreementItem[] {
  const { ids, rows } = inspect(picture)
  const known = new Set(ops.flatMap((op) => ("id" in op && creation(op) ? [op.id] : [])))
  return rows.flatMap(({ item }) => (ids.has(item.id) && !known.has(item.id) ? [item] : []))
}

export function takeOver(picture: string | undefined, ops: readonly Op[]): Op[] {
  const { ids, receipts, rows } = inspect(picture)
  const { rules, drops } = project(ops, { threshold: 1 })
  const seen = new Map<string, Op>()
  for (const { item } of rows) {
    const { id, by, scope, text, since, last, n } = item
    const known = rules.get(id)
    if (!known && ids.has(id)) continue
    if (known) {
      if (!known.literal || known.state !== "live" || known.keys.length || known.clears.length) continue
      if (n <= known.n && (last ?? "") <= (known.last ?? "") && (since ?? "") <= (known.since ?? "")) continue
    }
    const t = since ? Date.parse(since) : 0
    const drop = drops.get(normalizeAgreementText(text, true))
    if (by === "agent" && drop !== undefined && day(t) <= day(drop)) continue
    const next = { op: "seen", t, id, by, text, scope, n, ...(last && { last }) } as const
    seen.set(line(next), next)
  }
  const additions: Op[] = []
  if (seen.size || (!ids.size && ops.every((op) => op.op === "source"))) {
    for (const op of ops) if (op.op === "used") receipts.delete(op.ev)
    for (const ev of receipts) additions.push({ op: "used", ev })
  }
  return additions.concat([...seen.values()])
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
  const pending = rows.filter(({ item }) => ids.has(item.id) && !rules.has(item.id))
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

// The released planner already resolved the old row. Keep unrelated rows, including missing victims.
export function releasedStep(picture: string | undefined, pre: string | undefined, post: string | undefined) {
  if (!picture || !pre || !post) return picture
  const saved = new Map(inspect(post).rows.map(({ item }) => [item.id, item.text]))
  const old = new Set(
    inspect(pre)
      .rows.filter(({ item }) => saved.has(item.id) && saved.get(item.id) !== item.text)
      .map((row) => row.raw),
  )
  return picture
    .split("\n")
    .filter((raw) => !old.has(raw))
    .join("\n")
}
