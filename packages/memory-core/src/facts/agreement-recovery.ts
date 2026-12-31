import { reconcile } from "../agreements/images"
import { appendLog } from "../agreements/ops"
import { takeOver } from "../agreements/picture"
import { ledgerPaths, planImages, readImages, readSurfaces } from "../agreements/publication"
import { AGREEMENTS_PATH, type AgreementsPolicy } from "../agreements/types"
import type { GitMemoryRepo } from "../git"
import type { FactsBatch } from "./extraction"
import type { FactsApplyRecovery } from "./mutation-plan"

export interface AgreementRecoveryInput {
  readonly batch: FactsBatch
  readonly agreementsPolicy?: AgreementsPolicy | undefined
  readonly publishRecovery?: ((recovery: FactsApplyRecovery) => Promise<void>) | undefined
}

export async function unionAgreementRecovery(repo: GitMemoryRepo, recovery: FactsApplyRecovery, parent: string) {
  const entries = recovery.paths.filter((entry) => ledgerPaths.includes(entry.path))
  const current = await repo.pathState.captureAll(ledgerPaths)
  const read = (side: "pre" | "post") => readImages(repo, new Map(entries.map((entry) => [entry.path, entry[side]])))
  const before = await read("pre")
  const plan = await read("post")
  const now = await readSurfaces(repo, parent, current, entries)
  if (recovery.agreementLogVersion === 1 && entries.length !== ledgerPaths.length)
    throw new TypeError("Incomplete agreement recovery")
  // The released planner already made its decision. Migrate that snapshot at
  // its original base, before combining it with a possibly migrated HEAD.
  if (entries.length === 1 && entries[0]?.path === AGREEMENTS_PATH) {
    const planned = takeOver(plan.picture, [], now.log === undefined)
    const base = { ...plan, log: appendLog("", planned) }
    return planImages(repo, current, reconcile(now, before, base, recovery.agreementThreshold))
  }
  return planImages(repo, current, reconcile(now, before, plan, recovery.agreementThreshold))
}
