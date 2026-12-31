import type { FactsRecoveryPath } from "../facts/mutation-plan"
import { mergeNote } from "../facts/recovery-lines"
import type { GitMemoryRepo } from "../git"
import { reconcile } from "./images"
import { ledgerPaths, planImages, readImages, readSurfaces } from "./publication"

// A descendant can have captured an old checkout. Reconstruct the effect of
// the published commit against the descendant, retaining concurrent edits.
export async function repairPaths(repo: GitMemoryRepo, head: string, paths: readonly FactsRecoveryPath[]) {
  const states = await repo.pathState.captureAll(paths.map((entry) => entry.path))
  const read = (side: "pre" | "post") => readImages(repo, new Map(paths.map((entry) => [entry.path, entry[side]])))
  const images = reconcile(await readSurfaces(repo, head, states), await read("pre"), await read("post"))
  const repair = await planImages(repo, states, images)
  for (const entry of paths) {
    if (ledgerPaths.includes(entry.path)) continue
    const state = states.get(entry.path)
    if (!state || (await repo.status([entry.path])).trim())
      throw Object.assign(new Error("Waiting for uncommitted changes in " + entry.path), { waiting: true })
    repair.push(await mergeNote(repo, entry, state))
  }
  return repair
}
