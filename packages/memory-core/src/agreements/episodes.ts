import { normalizeAgreementText } from "./format"
import { ended } from "./row-fields"
import { line } from "./ops"
import type { Projection, Rule, Refusal } from "./project"

const QUESTION_DAYS = 14

export type Episode =
  { kind: "refusal"; key: string; rule: Refusal } | { kind: "eviction" | "proposal" | "flag"; key: string; rule: Rule }

export function episodes(projection: Projection, now = Date.now()): Episode[] {
  const result: Episode[] = []
  for (const rule of projection.rules.values()) {
    if (ended(rule, now)) continue
    if (rule.cause) result.push({ kind: "eviction", key: line(rule.cause), rule })
    if (rule.proposal) result.push({ kind: "proposal", key: line(rule.proposal), rule })
    if (rule.status === "needs-human") {
      result.push({ kind: "flag", key: JSON.stringify([rule.id, rule.clears]), rule })
    }
  }
  for (const rule of projection.refused) {
    // Nobody answers a question about a remark from weeks ago.
    if (rule.why && now - rule.t >= QUESTION_DAYS * 86_400_000) continue
    if (!ended(rule, now)) result.push({ kind: "refusal", key: rule.id, rule })
  }
  return result.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

export function groupNotices(fresh: readonly Episode[]): Episode[][] {
  const groups = new Map<string, Episode[]>()
  for (const episode of fresh) {
    const key = normalizeAgreementText(episode.rule.text, episode.kind !== "refusal" && episode.rule.literal)
    const group = groups.get(key)
    if (group) group.push(episode)
    else groups.set(key, [episode])
  }
  return [...groups.values()]
}
