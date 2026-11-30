import type { Outcome } from "./scenario-run"
import { type DeclaredVersions, maskDeclaredVersions } from "./version-mask"

const REGENERATE = "regenerate with bun script/sdk-parity/scenario-run.ts --out script/sdk-parity/goldens.json"

// The committed goldens are the reviewer's view of the comparison (design 7.4); the gate never reads them as truth, and
// they must equal the head's live outcomes with the head's declared versions masked (#15464), so an edited golden with
// unchanged behaviour fails here while a version-only bump leaves them current.
export function goldenProblems(
  committed: Readonly<Record<string, Outcome>>,
  live: Readonly<Record<string, Outcome>>,
  versions: DeclaredVersions | undefined,
): string[] {
  const ids = new Set([...Object.keys(committed), ...Object.keys(live)])
  return [...ids].toSorted().flatMap((id) => {
    const outcome = live[id]
    const expected = outcome === undefined || versions === undefined ? outcome : maskDeclaredVersions(outcome, versions)
    if (outcome !== undefined && expected === undefined)
      return [`goldens.json ${id}: the live outcome prints a version placeholder itself, so it cannot be masked`]
    return JSON.stringify(committed[id]) === JSON.stringify(expected)
      ? []
      : [`goldens.json ${id} differs from the scenario's live outcome; ${REGENERATE}`]
  })
}
