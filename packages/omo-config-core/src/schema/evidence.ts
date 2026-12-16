import * as z from "zod"

import type { OmoConfigDiagnosticKind } from "../loader/report-kinds"

const DEFAULT_EVIDENCE_RETENTION_DAYS = 30

/**
 * QA evidence the agents write under the project's `.omo/evidence/`. At session start, folders whose newest file is
 * older than `retention_days` are deleted; `0` turns the sweep off.
 */
export const OmoEvidenceSettingsSchema = z
  .object({
    retention_days: z.number().int().min(0).optional(),
  })
  .strict()

export type OmoEvidenceSettings = z.infer<typeof OmoEvidenceSettingsSchema>

// Each of these means a config file, or a value in one, was dropped, so the loaded policy may not be the one the user
// wrote. Unknown and deprecated keys leave every recognised value in place, so they do not count.
const POLICY_UNRELIABLE_KINDS: ReadonlySet<OmoConfigDiagnosticKind> = new Set([
  "invalid-value",
  "parse",
  "profile",
  "read",
  "validation",
])

/**
 * `evidence.retention_days` from one config load. The sweep deletes files, so a load that dropped a file or a value
 * throws, naming the failures, instead of falling back to the default (#10799); only an absent setting gets it.
 */
export function resolveEvidenceRetentionDays(loaded: {
  readonly config: { readonly evidence?: OmoEvidenceSettings | undefined }
  readonly diagnostics: readonly { readonly kind: OmoConfigDiagnosticKind; readonly message: string }[]
}): number {
  const failures = loaded.diagnostics.filter((diagnostic) => POLICY_UNRELIABLE_KINDS.has(diagnostic.kind))
  if (failures.length > 0) throw new Error(failures.map((diagnostic) => diagnostic.message).join("; "))
  return loaded.config.evidence?.retention_days ?? DEFAULT_EVIDENCE_RETENTION_DAYS
}
