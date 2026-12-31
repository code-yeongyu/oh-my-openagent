import { markdownLines, prose, replaceLocalLinks } from "./completion-note-text"

const MAX_HOPS = 5

/** A link label names a destination. It does not give a link-only note text of its own. */
function linksOnly(path: string, body: string, tree: ReadonlyMap<string, string>): string[] | undefined {
  const targets: string[] = []
  for (const line of markdownLines(body)) {
    const text = line.code ? line.text : prose(line.text)
    if (!text) continue
    if (line.code) return undefined
    // A section title counts during preservation, but cannot make a dead index usable.
    if (/^#{1,6}\s/.test(text) && !/[.!?。！？다요마]$/u.test(text.replace(/\s+#+$/, ""))) continue
    const rest = replaceLocalLinks(path, text, (target, _, wiki) => {
      targets.push(wiki && !tree.has(target) ? target + ".md" : target)
      return ""
    })
    // A separator between links ("|", "·") is layout: only a letter or a digit is text.
    if (/[\p{L}\p{N}]/u.test(rest)) return undefined
  }
  return targets
}

/** Propagate reachability one edge per pass, so cycles, branching and shared tails have the same five-hop bound. */
export function findHollowNotes(tree: ReadonlyMap<string, string>, changed: ReadonlySet<string>): string[] {
  const reachable = new Set<string>()
  const links = new Map<string, string[]>()
  for (const [path, body] of tree) {
    const targets = linksOnly(path, body, tree)
    if (targets === undefined) reachable.add(path)
    else if (targets.length) links.set(path, targets)
  }
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const next = []
    for (const [path, targets] of links) {
      if (targets.some((target) => reachable.has(target))) next.push(path)
    }
    if (!next.length) break
    for (const path of next) {
      links.delete(path)
      reachable.add(path)
    }
  }
  return [...links.keys()].filter((path) => changed.has(path))
}
