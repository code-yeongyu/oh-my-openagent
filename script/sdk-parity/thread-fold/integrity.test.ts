import { expect, test } from "bun:test"
import original from "./read-before.json"
import { foldProof, type Captured } from "./proof"
import candidate from "./read-after.json"
import { caseDigest } from "./proof"
const base = original as unknown as Captured[],
  head = candidate as unknown as Captured[]
const ids = base.filter((b) => b.definition.row === "threads.readAfterWait").map((b) => b.definition.id)
const check = (b: Captured[], h: Captured[]) => foldProof(b, h, ids).failures
test("built fold binds the complete original inventory, actual retained calls, observed effects and authority", () => {
  expect(check(base, head)).toEqual([])
  expect(
    check(
      base.filter((b) => b.definition.id !== ids[0]),
      head,
    ),
  ).not.toEqual([])
  expect(check(base, head.slice(1))).not.toEqual([])
  const map = (fn: (c: Captured) => Captured) => head.map((c, i) => (i === 0 ? fn(c) : c))
  expect(
    check(
      base,
      map((c) => ({ ...c, actual: { ...c.actual, member: "threads.receipt" } })),
    ),
  ).not.toEqual([])
  expect(
    check(
      base,
      map((c) => ({
        ...c,
        actual: { ...c.actual, observed: [...c.actual.observed, { port: "host", op: "wake", args: {} }] },
      })),
    ),
  ).not.toEqual([])
  expect(
    check(
      base,
      map((c) => ({ ...c, definition: { ...c.definition, principal: { kind: "connector", binding: "wrong" } } })),
    ),
  ).not.toEqual([])
  expect(
    check(
      base,
      head.filter((c) => c.definition.id !== "threads.read/waiting-read-refuses-connector"),
    ),
  ).not.toEqual([])
  expect(
    check(
      base.filter((b) => b.definition.id !== "threads.read/retained-before-fold"),
      head,
    ),
  ).not.toEqual([])
  expect(caseDigest(base)).not.toBe(caseDigest(head))
})

test("wall time may vary only on waited_ms of the named 5000ms remote wait under its real 3000ms quiet grace", () => {
  const mutate = (id: string, f: (r: Captured) => void) => {
    const rows = structuredClone(head)
    const r = rows.find((x) => x.definition.id === id)
    if (!r) throw Error(id)
    f(r)
    return rows
  }
  const id = "threads.read/wait-on-other-device"
  const waitOf = (r: Captured) => Reflect.get(Object(r.actual.answered), "wait")
  for (const ms of [2999, 5001])
    expect(
      check(
        base,
        mutate(id, (r) => {
          waitOf(r).waited_ms = ms
        }),
      ),
    ).not.toEqual([])
  expect(
    check(
      base,
      mutate(id, (r) => {
        waitOf(r).status = "running"
      }),
    ),
  ).not.toEqual([])
  expect(
    check(
      base,
      mutate(id, (r) => {
        Reflect.set(r.definition.input, "wait_ms", 5001)
      }),
    ),
  ).not.toEqual([])
  expect(
    check(
      base,
      mutate(id, (r) => {
        Reflect.set(r.actual, "observed", r.actual.observed.slice(1))
      }),
    ),
  ).not.toEqual([])
  expect(
    check(
      base,
      mutate("threads.read/wait-settles", (r) => {
        waitOf(r).waited_ms = 3001
      }),
    ),
  ).not.toEqual([])
})
