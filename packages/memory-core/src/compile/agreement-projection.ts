import { readLedger } from "../agreements/ledger"
import { agreementSection } from "./agreement-section"
import type { GitMemoryRepo } from "../git"

export async function readAgreementProjection(
  repo: GitMemoryRepo,
  revision: string,
  threshold?: number,
  now = Date.now(),
) {
  const view = await readLedger(repo, revision, { threshold })
  return agreementSection(view, now)
}
