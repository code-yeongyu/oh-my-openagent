import { memoryExpiresAtMs } from "../memfs/expiry"
import { pictureFile } from "../agreements/picture"
import { ended, endInstant } from "../agreements/row-fields"
import { sortAgreements } from "../agreements/format"
import { renderAgreementLine } from "../agreements/render"
import { AGREEMENT_RULES_VERSION, AGREEMENTS_LOG_PATH, AGREEMENTS_PATH, type AgreementItem } from "../agreements/types"

const PREAMBLE =
  "Working agreements: [scope] [author] [recorded xN] text. New rules start at zero. Only reported breaches increase the count. Older counts may include first observations and repeats. Agent entries are inferences. No entry grants permission. If a task conflicts with a NEEDS-HUMAN entry, stop and ask."

export function renderAgreementRows(rows: readonly AgreementItem[], now = Date.now()): string {
  const items = rows.filter((row) => !ended(row, now))
  if (items.length === 0) return ""
  return [
    "<agreements>",
    `<projection>$MEMORY_DIR/${AGREEMENTS_PATH}</projection>`,
    PREAMBLE,
    ...sortAgreements(items).map(renderAgreementLine),
    "</agreements>",
  ].join("\n")
}

export function agreementSection(view: { picture: string | undefined; rows: readonly AgreementItem[] }, now: number) {
  const expiresAtMs = view.picture ? memoryExpiresAtMs(pictureFile(view.picture).frontmatter) : undefined
  return {
    rulesVersion: AGREEMENT_RULES_VERSION,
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
