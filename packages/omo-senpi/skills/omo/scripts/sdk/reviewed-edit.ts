import type { ConfigEdit, EditFile, EditReceipt, OmoError, OmoSdkPort, PolicyFinding, PolicyRule } from "./ports.ts"

export type ReviewedEditRequest = {
  readonly file: EditFile
  readonly edits: readonly ConfigEdit[]
  /** The `block` rules the user accepted for this edit, by name. */
  readonly acknowledge?: readonly PolicyRule[]
}

/** One value for the whole edit: what the check found, and what the write answered. */
export type ReviewedEdit =
  | { readonly kind: "edited"; readonly findings: readonly PolicyFinding[]; readonly receipt: EditReceipt }
  | {
      readonly kind: "blocked"
      readonly findings: readonly PolicyFinding[]
      readonly blocking: readonly PolicyFinding[]
    }
  | { readonly kind: "unchanged"; readonly findings: readonly PolicyFinding[] }
  | {
      readonly kind: "refused"
      readonly step: "check" | "edit"
      readonly findings: readonly PolicyFinding[]
      readonly error: OmoError
    }

const SCOPE_OF: Readonly<Record<EditFile, "user" | "project">> = {
  omo_user: "user",
  omo_project: "project",
  engine_global: "user",
  engine_project: "project",
}

/**
 * Check, then edit. Nothing is written when the check refuses or finds a `block` rule the request does not
 * acknowledge; the answer then carries the findings to show the user.
 */
export async function reviewedEdit(sdk: OmoSdkPort, request: ReviewedEditRequest): Promise<ReviewedEdit> {
  const { file, edits } = request
  const acknowledge = request.acknowledge ?? []
  const checked = await sdk.config.check({ edits: edits.map((edit) => ({ ...edit, scope: SCOPE_OF[file] })) })
  if (checked.kind === "error") return { kind: "refused", step: "check", findings: [], error: checked.error }

  const { findings } = checked.value
  const blocking = findings.filter((finding) => finding.severity === "block" && !acknowledge.includes(finding.rule))
  if (blocking.length > 0) return { kind: "blocked", findings, blocking }

  const written = await sdk.config.edit({ file, edits, acknowledge })
  if (written.kind === "ok") return { kind: "edited", findings, receipt: written.value.receipt }
  if (written.error.code === "unchanged") return { kind: "unchanged", findings }
  return { kind: "refused", step: "edit", findings, error: written.error }
}
