import { appendLog, parseLog, type Op } from "./ops"
import { parseAgreementEventLine } from "./events"
import type { Sighting } from "./sightings"
import { draw, takeOver, unionPictures, waitingRows } from "./picture"
import { project } from "./project"
import { DEFAULT_AGREEMENTS_POLICY } from "./types"

export interface Images {
  readonly log: string | undefined
  readonly picture: string | undefined
}

export function ledgerInput({ log, picture }: Images, fixed?: readonly Sighting[]) {
  const { ops, bad } = parseLog(log ?? "")
  const migration = takeOver(picture, ops, fixed)
  return { ops: ops.concat(migration), migration, bad }
}

export function renderChange(
  before: Images,
  changes: { ops: readonly Op[]; corrections?: readonly Sighting[] },
  threshold = DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
): RequiredImages {
  const { ops, migration } = ledgerInput(before, changes.corrections)
  return {
    log: appendLog(before.log ?? "", [...migration, ...changes.ops]),
    picture: draw(before.picture, [...ops, ...changes.ops], threshold),
  }
}

export type RequiredImages = { log: string; picture: string }

function lines(log = "") {
  return log.split("\n").map((raw) => (raw.endsWith("\r") ? raw.slice(0, -1) : raw))
}

function events(picture = "") {
  return picture
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => parseAgreementEventLine(line))
}

// Released writers can omit receipts on a rewrite. Carry those lines
// forward in the working copy without staging anything or replacing rows.
export function withMissingReceipts(head: Images, work: Images) {
  if (!work.picture || work.picture === head.picture) return
  const present = new Set(events(work.picture))
  const missing = events(head.picture).filter((line) => !present.has(line))
  if (missing.length) return work.picture + (work.picture.endsWith("\n") ? "" : "\n") + missing.join("\n") + "\n"
}

export function union(head: Images, index: Images, work: Images, released?: string): Images {
  const logs = [...new Set([head.log, work.log, index.log].filter((log) => log !== undefined))]
  let log = logs.shift()
  if (log !== undefined) {
    log = appendLog(log, [])
    const present = new Set(lines(log))
    for (const image of logs) {
      if (image.startsWith(log)) {
        log = appendLog(image, [])
        for (const raw of lines(log)) present.add(raw)
        continue
      }
      for (const raw of image.split("\n")) {
        const key = raw.endsWith("\r") ? raw.slice(0, -1) : raw
        if (present.has(key) || !raw) continue
        present.add(key)
        log += raw + "\n"
      }
    }
  }
  const pictures = [...new Set([work.picture, head.picture, index.picture, released].filter((p) => p !== undefined))]
  return { log, picture: pictures.length > 1 ? unionPictures(pictures) : pictures[0] }
}

export function calculate(images: Images, threshold: number) {
  const { ops, bad } = ledgerInput(images)
  return { ...images, ops, bad, waiting: waitingRows(images.picture, ops), ...project(ops, { threshold }) }
}
