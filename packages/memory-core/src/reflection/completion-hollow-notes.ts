import { posix } from "node:path"

const MAX_HOPS = 5

/** A link label names a destination. It does not give a link-only note text of its own. */
function linksOnly(path: string, body: string, tree: ReadonlyMap<string, string>): string[] | undefined {
  const targets: string[] = []
  for (const line of body.split(/\r?\n/)) {
    const text = line.trim()
    if (!text || /^#{1,6}(?:\s|$)/.test(text)) continue
    const rest = text
      .replace(/^(?:[-+*]|\d+[.)])\s+/, "")
      .replace(/\[\[([^\]\n]+)\]\]/g, (_, inner: string) => {
        const target = posix.normalize(inner.split(/[|#]/, 1)[0]?.trim() || path)
        targets.push(tree.has(target) ? target : target + ".md")
        return ""
      })
      .replace(/(?<!!)\[[^\]\n]*\]\((<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g, (_, inner: string) => {
        const target = inner.replace(/^<|>$/g, "").split("#", 1)[0]
        targets.push(target ? posix.join(posix.dirname(path), target) : path)
        return ""
      })
    if (rest.trim()) return undefined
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
