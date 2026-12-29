import { isDeepStrictEqual as equal } from "node:util"

export type Transition = { inventory: string; id: string; before: unknown; after: unknown }

/** Compare all fixture cases, not only the declared differences. These are not golden-scenario exemptions. */
export function fixtureProblems(
  inventory: string,
  original: Readonly<Record<string, unknown>>,
  candidate: Readonly<Record<string, unknown>>,
  records: readonly Transition[],
): string[] {
  const errors: string[] = []
  const declared = new Map<string, Transition>()
  for (const row of records.filter((r) => r.inventory === inventory)) {
    if (declared.has(row.id)) errors.push(row.id + ": duplicate")
    declared.set(row.id, row)
  }
  for (const id of new Set([...Object.keys(original), ...Object.keys(candidate), ...declared.keys()])) {
    if (!Object.hasOwn(original, id) || !Object.hasOwn(candidate, id)) {
      errors.push(id + ": fixture drift")
      continue
    }
    const entry = declared.get(id),
      before = original[id],
      after = candidate[id]
    if (equal(before, after)) {
      if (entry) errors.push(id + ": no change")
      continue
    }
    if (!entry) {
      errors.push(id + ": undeclared change")
      continue
    }
    if (!equal(before, entry.before)) errors.push(id + ": wrong before")
    if (!equal(after, entry.after)) errors.push(id + ": wrong after")
  }
  return errors
}
