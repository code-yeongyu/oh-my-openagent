import { appendLog, parseLog, type Op } from "./ops"
import { draw, takeOver, unionPictures, waitingRows } from "./picture"
import { project } from "./project"
import { DEFAULT_AGREEMENTS_POLICY } from "./types"

export interface Images {
  readonly log: string | undefined
  readonly picture: string | undefined
}

export function ledgerInput({ log, picture }: Images) {
  const { ops, bad } = parseLog(log ?? "")
  const migration = takeOver(picture, ops, log === undefined)
  return { ops: ops.concat(migration), migration, bad }
}

export function renderChange(
  before: Images,
  changes: { ops: readonly Op[]; receipts?: readonly string[] },
  threshold = DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
): RequiredImages {
  const { ops, migration } = ledgerInput(before)
  return {
    log: appendLog(before.log ?? "", [...migration, ...changes.ops]),
    picture: draw(before.picture, [...ops, ...changes.ops], changes.receipts, threshold),
  }
}

export type RequiredImages = { log: string; picture: string }

export function unionLog(now: string, others: readonly string[]): string {
  const present = new Set(now.split(/\r?\n/))
  let log = now && !now.endsWith("\n") ? now + "\n" : now
  for (const image of others)
    for (const raw of image.split("\n")) {
      const key = raw.endsWith("\r") ? raw.slice(0, -1) : raw
      if (present.has(key) || !raw) continue
      present.add(key)
      log += raw + "\n"
    }
  return log
}

export function reconcile(now: Images, before: Images, plan: Images, threshold?: number): RequiredImages {
  const log = unionLog(now.log ?? "", [before.log ?? "", plan.log ?? ""])
  const picture = unionPictures([now.picture, plan.picture, before.picture])
  const { ops } = parseLog(log)
  const additional = takeOver(picture, ops, now.log === undefined && before.log === undefined && plan.log === undefined)
  return { log: appendLog(log, additional), picture: draw(picture, [...ops, ...additional], [], threshold) }
}

export function calculate(images: Images, threshold: number) {
  const { ops, bad } = ledgerInput(images)
  return { ...images, ops, bad, waiting: waitingRows(images.picture, ops), ...project(ops, { threshold }) }
}
