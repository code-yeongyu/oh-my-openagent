import * as z from "zod"

export const DEFAULT_EVIDENCE_RETENTION_DAYS = 30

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

export function resolveEvidenceRetentionDays(config: { readonly evidence?: OmoEvidenceSettings | undefined }): number {
  return config.evidence?.retention_days ?? DEFAULT_EVIDENCE_RETENTION_DAYS
}
