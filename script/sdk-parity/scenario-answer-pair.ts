import { normalizer } from "./normalize"
import type { TableScenario } from "./scenario-table"
const canon = (v: unknown): string =>
  JSON.stringify(v, (_, o: unknown) =>
    o !== null && typeof o === "object" && !Array.isArray(o)
      ? Object.fromEntries(Object.entries(o).toSorted(([a], [b]) => a.localeCompare(b)))
      : o,
  )
const normalize = normalizer([])
/** Amendment 18. This proves only a planned pair; conformance still runs each answer twice, rejects instability, and checks its actual value. */
export function declaredAnswerPair(a: TableScenario, b: TableScenario): boolean {
  if (a.answer === undefined || b.answer === undefined || normalize(canon(a.answer)) === normalize(canon(b.answer)))
    return false
  const fixture = (s: TableScenario) => [
    s.principal,
    s.root,
    s.target,
    s.given ?? [],
    s.fault,
    s.abort,
    s.wait,
    Reflect.get(s, "before"),
    Reflect.get(s, "callbacks"),
    s.expect.map((e) => e.result ?? null),
  ]
  return canon(fixture(a)) === canon(fixture(b))
}
