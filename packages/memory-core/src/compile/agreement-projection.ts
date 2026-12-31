import { endInstant } from "../agreements/row-fields"
import { readLedger } from "../agreements/ledger"
import { renderAgreementRows } from "./agreement-section"
import { AGREEMENTS_PATH, AGREEMENTS_LOG_PATH } from "../agreements/types"
import { memoryExpiresAtMs } from "../memfs/expiry"
import { pictureFile } from "../agreements/picture"
import type { GitMemoryRepo } from "../git"

export async function readAgreementProjection(
  repo: GitMemoryRepo,
  revision: string,
  threshold?: number,
  now = Date.now(),
) {
  const view = await readLedger(repo, revision, { threshold })
  const expiresAtMs = view.picture ? memoryExpiresAtMs(pictureFile(view.picture).frontmatter) : undefined
  return {
    relativePath: AGREEMENTS_PATH,
    description: "",
    body: renderAgreementRows(view.rows, now),
    ends: view.rows.flatMap((row) => {
      const expiresAtMs = endInstant(row)
      return expiresAtMs === undefined ? [] : [{ path: AGREEMENTS_LOG_PATH, expiresAtMs }]
    }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  }
}
