import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { noteLines } from "./completion-note-text"
import { ARCHIVE_PATH } from "./link-rewrite"

type Texts = ReadonlyMap<string, string>
type Counts = Map<string, number>

const body = (text: string) => FRONTMATTER_RE.exec(text)?.[2] ?? text

function difference(before: readonly string[], after: readonly string[]) {
  const counts: Counts = new Map()
  for (const line of before) counts.set(line, (counts.get(line) ?? 0) - 1)
  for (const line of after) counts.set(line, (counts.get(line) ?? 0) + 1)
  return counts
}

function person(path: string): string {
  return path.startsWith("people/") ? (path.slice("people/".length).split("/")[0]?.replace(/\.md$/, "") ?? "") : ""
}

/** Count the same departures and arrivals after link repair. Restoring a path reverses its entire change. */
export function lineBalance() {
  const changes = new Map<string, Counts>()
  const totals: Counts = new Map()
  const owners = new Map<string, Counts>()

  function adjust(path: string, deltas: Counts, sign: 1 | -1) {
    const owner = person(path)
    const counts = owners.get(owner) ?? new Map<string, number>()
    owners.set(owner, counts)
    for (const [line, delta] of deltas) {
      if (!delta) continue
      totals.set(line, (totals.get(line) ?? 0) + sign * delta)
      counts.set(line, (counts.get(line) ?? 0) + sign * delta)
    }
  }

  function record(path: string, before: readonly string[], after: readonly string[]) {
    const deltas = difference(before, after)
    changes.set(path, deltas)
    adjust(path, deltas, 1)
  }

  function restore(path: string) {
    const deltas = changes.get(path)
    if (deltas) adjust(path, deltas, -1)
    changes.delete(path)
  }

  function losses(path: string, soul: boolean) {
    const owner = person(path)
    let lost = 0
    for (const [line, delta] of changes.get(path) ?? []) {
      if (delta >= 0) continue
      // A shared copy can cover a person's card, but it cannot cover two missing copies.
      const personal = (owners.get(owner)?.get(line) ?? 0) + (owners.get("")?.get(line) ?? 0)
      if (soul || (totals.get(line) ?? 0) < 0 || (owner && personal < 0)) lost++
    }
    return lost
  }

  return { record, restore, losses }
}

/** Only new occurrences can account for a move. Ignore copies already at the destination. */
export function lineMovements(before: Texts, after: Texts, rebased = false) {
  const lost = new Map<string, Counts>()
  const gains = new Map<string, Counts>()
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (!path.endsWith(".md")) continue
    // Compare links as written until repair has rebased relative links from their old folder.
    const lines = (text = "") => noteLines(rebased ? path : "note.md", body(text), (target) => target)
    const missing: Counts = new Map()
    for (const [line, delta] of difference(lines(before.get(path)), lines(after.get(path)))) {
      if (delta < 0) missing.set(line, -delta)
      if (delta <= 0) continue
      const destinations = gains.get(line) ?? new Map<string, number>()
      destinations.set(path, delta)
      gains.set(line, destinations)
    }
    if (missing.size) lost.set(path, missing)
  }

  function destination(from: string, whole: boolean) {
    const missing = lost.get(from)
    if (!missing) return
    let candidates: Counts | undefined
    for (const line of missing.keys()) {
      const paths = gains.get(line)
      if (!paths) return
      if (!candidates || paths.size < candidates.size) candidates = paths
    }
    const required = [...missing]
    let found: string | undefined
    for (const to of candidates?.keys() ?? []) {
      if (whole && (before.has(to) || to === ARCHIVE_PATH)) continue
      if (!required.every(([line, count]) => (gains.get(line)?.get(to) ?? 0) >= count)) continue
      if (found) return
      found = to
    }
    return found
  }

  // A destination with two possible origins has no single folder for resolving relative links.
  const origins = new Map<string, string | undefined>()
  for (const from of lost.keys()) {
    if (after.has(from)) continue
    const to = destination(from, true)
    if (to) origins.set(to, origins.has(to) ? undefined : from)
  }
  const moved = new Map<string, string>()
  for (const [to, from] of origins) if (from) moved.set(from, to)

  function links(path: string, text: string) {
    const targets: string[] = []
    noteLines(path, body(text), (target, wiki) => {
      targets.push(wiki && !target.endsWith(".md") ? target + ".md" : target)
      return target
    })
    return targets
  }

  // Both notes may still exist and a guide may already link to both. Compare link counts, not membership.
  function keepRoutes(restored: Map<string, string>) {
    for (const guide of restored.keys()) {
      const origin = origins.get(guide)
      if (origin && !restored.has(origin)) restored.set(origin, `the dream could not move the note to ${guide}`)
      const old = before.get(guide)
      const next = after.get(guide)
      if (!old || !next) continue
      const delta = difference(links(guide, old), links(guide, next))
      for (const [from, count] of delta) {
        if (count >= 0 || !after.has(from)) continue
        const to = destination(from, false)
        if (!to || (delta.get(to) ?? 0) <= 0) continue
        for (const path of [from, to])
          if (!restored.has(path)) restored.set(path, `${guide} stays as it was and needs the passage in ${from}`)
      }
    }
  }
  return { moved, keepRoutes }
}
