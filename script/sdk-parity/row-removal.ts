import { ROOT_CALL_ANSWERS } from "../../packages/omo-senpi/src/components/omo-sdk/contract/call-answers"
import type { GateInput } from "./gate"

const marker = "SDK-Parity-Row-Removed"
export const REMOVAL_MARK = "#row-removed="
export type RowRemoval = { readonly removed: string; readonly replacement: string }
export const removalMark = ({ removed, replacement }: RowRemoval): string => `${removed}${REMOVAL_MARK}${replacement}`

export function parseRemovals(body: string) {
  const mappings: RowRemoval[] = []
  const problems: string[] = []
  for (const line of body.matchAll(/^SDK-Parity-Row-Removed:(.*)$/gim)) {
    const pair = /^([\w.-]+)\s+->\s+([\w.-]+)$/.exec((line[1] ?? "").trim())
    const [, removed, replacement] = pair ?? []
    if (!removed || !replacement) problems.push(`${marker}: expected <removed-id> -> <replacement-id>`)
    else if (mappings.some((mapping) => mapping.removed === removed)) problems.push(`${marker} names ${removed} twice`)
    else mappings.push({ removed, replacement })
  }
  return { mappings, problems }
}

export const FOLD_LINE = "SDK-Parity-Row-Folded: threads.readAfterWait -> threads.read"
export function declaredRemovals(input: GateInput) {
  // ROOT_CALL_ANSWERS is the table assembleRoot iterates to export its members, including pending calls.
  // Removing an obsolete row neither clears the replacement's gap nor proves its conformance.
  const { mappings, problems } = parseRemovals(input.body)
  const accepted: RowRemoval[] = []
  for (const mapping of mappings) {
    const { removed, replacement } = mapping
    const before = input.base.rows?.find((row) => row.id === replacement)
    const after = input.head.rows.find((row) => row.id === replacement)
    let reason: string | undefined
    if (!input.base.rows?.some((row) => row.id === removed) || !input.base.unresolved?.some((e) => e.id === removed))
      reason = `${removed} was not an unresolved registry row at the merge base`
    else if (input.head.rows.some((row) => row.id === removed) || input.head.unresolved.some((e) => e.id === removed))
      reason = `${removed} must leave both the registry and unresolved.json`
    else if (mappings.some((other) => other.removed === replacement))
      reason = `${replacement} is itself named for removal`
    else if (
      before?.kind !== "capability" ||
      after?.kind !== "capability" ||
      before.sdk !== after.sdk ||
      !Object.hasOwn(ROOT_CALL_ANSWERS, after.sdk)
    )
      reason = `${replacement} must retain its registry capability and exported SDK binding`
    if (reason === undefined) accepted.push(mapping)
    else problems.push(`${marker}: ${removed} -> ${replacement}: ${reason}`)
  }
  const folds = input.body.split(/\r?\n/).filter((l) => l.startsWith("SDK-Parity-Row-Folded:"))
  if (folds.length) {
    const source = input.base.rows?.find((r) => r.id === "threads.readAfterWait"),
      target = input.head.rows.find((r) => r.id === "threads.read")
    if (
      folds.length !== 1 ||
      folds[0] !== FOLD_LINE ||
      source?.today !== "yes" ||
      source.sdk !== "threads.readAfterWait" ||
      input.base.unresolved?.some((r) => r.id === source.id) ||
      input.head.rows.some((r) => r.id === source.id) ||
      target?.sdk !== "threads.read" ||
      !input.base.rows?.some((r) => r.id === target.id && r.today === "yes") ||
      !input.threadProjection?.fold ||
      input.threadProjection.failures.length
    )
      problems.push("SDK-Parity-Row-Folded: no exact verified built source and retained replacement")
    else accepted.push({ removed: source.id, replacement: target.id })
  }
  return { accepted: accepted.sort((a, b) => a.removed.localeCompare(b.removed)), problems }
}
