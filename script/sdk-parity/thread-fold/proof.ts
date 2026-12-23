import { createHash } from "node:crypto"
import { isDeepStrictEqual as same } from "node:util"
import type { TableScenario } from "../scenario-table"
import type { EffectEvidence } from "../conformance"

export type Captured = {
  definition: TableScenario
  actual: Pick<EffectEvidence, "row" | "member" | "kind" | "input" | "code" | "answered" | "observed" | "threw"> & {
    unstable: boolean
    steps?: Captured["actual"][]
  }
}
const read = "threads.read",
  wait = "threads.readAfterWait",
  receipt = "threads.receipt"
export const caseDigest = (value: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_k, v: unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
          : v,
      ),
    )
    .digest("hex")

/** A schema with each doc reduced to whether it says anything, so rewording passes and deleting or emptying fails. */
const docsPresent = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(docsPresent)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [
            key,
            key === "description" && typeof entry === "string" ? entry.trim() !== "" : docsPresent(entry),
          ]),
        )
      : value

/**
 * Whether a registered tool schema is the expected fold of its base: names, types, bounds, aliases, required groups and
 * which fields carry a doc exactly; a doc's wording is prose the fold does not own (#15221 U7), except `deadline_ms`,
 * whose doc states its unit and is compared whole.
 */
type Schema = { readonly properties?: Record<string, unknown>; readonly [key: string]: unknown }

export function sameSchema(actual: Schema, expected: Schema) {
  return (
    same(docsPresent(actual), docsPresent(expected)) &&
    same(actual.properties?.["deadline_ms"], expected.properties?.["deadline_ms"])
  )
}

/** Only the already-served current-turn waiting read is a built-row fold. Plain reads stay as the base target served them. */
export function foldProof(base: readonly Captured[], head: readonly Captured[], expectedSource: readonly string[]) {
  const failures: string[] = []
  const index = (rows: readonly Captured[]) => {
    const m = new Map<string, Captured>()
    for (const r of rows) {
      if (m.has(r.definition.id)) failures.push(r.definition.id + ": duplicate capture")
      m.set(r.definition.id, r)
    }
    return m
  }
  const before = index(base),
    after = index(head),
    sources = base.filter((r) => r.definition.row === wait)
  if (!sources.length || !same(sources.map((r) => r.definition.id).sort(), [...expectedSource].sort()))
    failures.push("missing or unexpected built source cases")
  function observation(a: Captured["actual"], key: string): unknown {
    if (a.member !== key || a.row !== key || a.threw !== undefined || a.unstable)
      failures.push(key + ": wrong or unstable member")
    const { member: _member, row: _row, steps, ...facts } = a
    return { ...facts, ...(steps ? { steps: steps.map((s) => observation(s, key)) } : {}) }
  }
  const used = new Set<string>()
  for (const b of base) {
    const id = b.definition.id
    if (id === read + "/retained-before-fold") continue
    if (![wait, receipt, read].includes(b.definition.row)) {
      failures.push(id + ": wrong source")
      continue
    }
    const mapped = id
      .replace(/^threads\.readAfterWait\//, read + "/wait-")
      .replace(/^threads\.receipt\//, read + "/receipt-")
    const h = after.get(mapped)
    used.add(mapped)
    if (!h || h.definition.row !== read) {
      failures.push(id + ": missing replacement")
      continue
    }
    const alreadyReadable = id === wait + "/no-wait"
    const original = alreadyReadable ? before.get(read + "/retained-before-fold") : b
    if (
      !original ||
      (alreadyReadable &&
        (b.actual.code !== "invalid_arguments" || b.actual.observed.length !== 0 || original.actual.member !== read))
    ) {
      failures.push(id + ": missing pre-existing target authority")
      continue
    }
    if (
      !same(b.definition.input, h.definition.input) ||
      !same(b.definition.principal, h.definition.principal) ||
      !same(original.definition.principal, h.definition.principal)
    )
      failures.push(id + ": input or principal changed")
    if (!alreadyReadable) {
      const { id: _a, row: _b, ...initial } = b.definition
      const { id: _c, row: _d, ...end } = h.definition
      if (!same(initial, end)) failures.push(id + ": fixture or expected effects changed")
    }
    const left = structuredClone(original.actual),
      right = structuredClone(h.actual)
    if (id === wait + "/on-other-device") {
      if (
        !same(b.definition.input, { thread: "studio/t-2", wait_ms: 5000 }) ||
        !same(
          b.actual.observed.map((c) => [c.port, c.op]),
          [
            ["host", "list_sessions"],
            ["remote", "devices.list"],
            ["remote", "sessions.list"],
            ["remote", "sessions.follow"],
            ["remote", "sessions.read"],
            ["remote", "sessions.read"],
          ],
        )
      )
        failures.push(id + ": wrong quiet grace input or observed port sequence")
      for (const r of [left, right]) {
        const elapsed = Reflect.get(Object(Reflect.get(Object(r.answered), "wait")), "waited_ms")
        if (!Number.isInteger(elapsed) || elapsed < 3000 || elapsed > 5000)
          failures.push(id + ": quiet grace outside observed window")
        else Reflect.set(Object(Reflect.get(Object(r.answered), "wait")), "waited_ms", "[3000,5000]")
      }
    }
    if (!same(observation(left, original.definition.row), observation(right, read)))
      failures.push(id + ": observed effects or answer changed")
  }
  for (const principal of ["person", "script", "service", "connector"]) {
    const id = read + "/waiting-read-refuses-" + principal,
      c = after.get(id)
    used.add(id)
    if (
      !c ||
      c.actual.member !== read ||
      c.definition.principal?.kind !== principal ||
      c.definition.input.wait_ms !== 0 ||
      c.actual.code !== "sender_not_allowed" ||
      c.actual.observed.length !== 0
    )
      failures.push(id + ": new waiting authority or side effect")
  }
  if ([...after.keys()].some((id) => !used.has(id))) failures.push("unexpected replacement case")
  return { failures, before: caseDigest(base), after: caseDigest(head) }
}
