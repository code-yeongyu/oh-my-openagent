import { normalizeAgreementText } from "./format"
import { line } from "./ops"
import type { Projection, Rule, Refusal } from "./project"

export type Episode =
  | { kind: "refusal"; key: string; rule: Refusal }
  | { kind: "eviction" | "proposal" | "flag"; key: string; rule: Rule }

export function episodes(projection: Projection): Episode[] {
  const result: Episode[] = []
  for (const rule of projection.rules.values()) {
    if (rule.cause) result.push({ kind: "eviction", key: line(rule.cause), rule })
    if (rule.proposal) result.push({ kind: "proposal", key: line(rule.proposal), rule })
    if (rule.status === "needs-human") {
      result.push({ kind: "flag", key: JSON.stringify([rule.id, rule.clears]), rule })
    }
  }
  for (const rule of projection.refused) result.push({ kind: "refusal", key: rule.id, rule })
  return result.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

export function groupNotices(fresh: readonly Episode[]): Episode[][] {
  const groups = new Map<string, Episode[]>()
  for (const episode of fresh) {
    const key = normalizeAgreementText(episode.rule.text)
    const group = groups.get(key)
    if (group) group.push(episode)
    else groups.set(key, [episode])
  }
  return [...groups.values()]
}
