import type { GitMemoryRepo } from "../git"
import { AGREEMENT_WRITE_REFUSAL, isAgreementFile } from "../memfs/agreement-paths"

// Check the complete write set as well as the individual tool arguments.
// A directory removal, for example, can include the picture.
export async function refuseAgreementsViolation(
  repo: GitMemoryRepo,
  paths: readonly string[],
): Promise<string | undefined> {
  if (!paths.some(isAgreementFile)) return undefined
  await repo.restorePaths(paths)
  return AGREEMENT_WRITE_REFUSAL
}
