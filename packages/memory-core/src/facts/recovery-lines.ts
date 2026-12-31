import { planPath } from "../agreements/publication"
import type { GitMemoryRepo, GitPathState } from "../git"
import { parseMemoryFile, renderMemoryFile } from "../memfs/frontmatter"
import { stampReceipt } from "../tools/claim-frontmatter"
import type { FactsRecoveryPath } from "./mutation-plan"

function occurrences(lines: string[]) {
  const counts = new Map<string, number>()
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1)
  return counts
}

// Only occurrences above the original baseline belong to this batch. Count
// matching occurrences already landed by sync against those additions.
function missingLines(before: string[], planned: string[], current: string[], successor: boolean) {
  const prior = occurrences(before)
  const present = occurrences(current)
  const seen = new Map<string, number>()
  return planned.filter((line) => {
    const n = (seen.get(line) ?? 0) + 1
    seen.set(line, n)
    return (
      line.startsWith("- ") &&
      n > Math.max(prior.get(line) ?? 0, (present.get(line) ?? 0) + (successor ? (prior.get(line) ?? 0) : 0))
    )
  })
}

export async function mergeNote(repo: GitMemoryRepo, saved: FactsRecoveryPath, now: GitPathState, successor = false) {
  const read = async (image: GitPathState["worktree"]) =>
    image.kind === "file" ? parseMemoryFile(await repo.pathState.readBlob(image.oid)) : undefined
  const lines = (body?: string) => body?.split(/\r?\n/) ?? []
  const current = await read(now.worktree)
  const planned = await read(saved.post.worktree)
  if (!planned) throw new Error("Missing planned note")
  if (!current) return { ...saved, pre: now }
  const before = await read(saved.pre.worktree)
  const missing = missingLines(lines(before?.body), lines(planned.body), lines(current.body), successor)
  if (!missing.length && now.index && now.worktree.kind === "file")
    return { path: saved.path, pre: now, post: { index: now.index, worktree: now.worktree } }
  const gap = current.body && !current.body.endsWith("\n") ? "\n" : ""
  const body = current.body + gap + missing.join("\n") + "\n"
  const header = stampReceipt(current, current.frontmatter, body, undefined)
  return planPath(repo, saved.path, now, renderMemoryFile(header, body))
}
