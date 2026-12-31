import { expect, test } from "bun:test"
import { decideCommand, decideMessage } from "./decide"
import { calculate, renderChange, union, type Images } from "./images"
import type { Op } from "./ops"
import { project } from "./project"

const id = "1234567890"
const today = Date.parse("2026-08-11")
const policy = { threshold: 3, limit: 128 }
const item = {
  op: "seen",
  t: today - 86400000,
  by: "human",
  id,
  text: "Check",
  scope: "global",
  last: "2026-08-10",
  n: 1,
} as const
function number(ops: Op[]) {
  return project(ops, policy).rules.get(id)?.n
}

test("a second clear covers all imported totals, including the part cleared on the other copy", () => {
  // given
  const ack = (ops: Op[]) => decideCommand(ops, { op: "ack", id }, today).ops
  const known: Op[] = [item]
  // when
  known.push(...ack(known))
  const merged = [...known, { ...item, n: 2 }]
  const second = ack(merged)
  // then
  expect([number(known), number(merged), number([...merged, ...second])]).toEqual([0, 1, 0])
  expect(second).toMatchObject([{ shown: 2 }])
})

test.each(["ack", "drop"] as const)("%s just before midnight covers a sighting from the next UTC day", (op) => {
  // given
  const prior = [{ ...item, last: "2026-08-11" }]
  // when
  const clear = decideCommand(prior, { op, id }, today - 1000)
  // then
  expect(clear.ops).toMatchObject([{ t: today, shown: 1 }])
  expect(number([...prior, ...clear.ops])).toBe(0)
})

test("seeds 78 and 90: retain unchanged sightings and apply the clear by day", () => {
  // given
  const initial: Op[] = [item, ...decideCommand([item], { op: "ack", id }, today - 1000).ops]
  const hit = decideMessage(
    initial,
    { op: "breach", id, source: { messageId: "m", sessionId: "s" }, sentAt: today },
    policy,
  )
  // when
  const ops = [...initial, ...hit.ops]
  const unchanged = [...ops, { ...item, n: 2 }]
  const rewrite = [...ops, { ...item, last: "2026-08-11" }]
  // then
  expect(hit.ops).toMatchObject([{ base: 1 }])
  expect(number(unchanged)).toBe(1)
  expect(number([...unchanged, ...decideCommand(unchanged, { op: "ack", id }, today).ops])).toBe(0)
  expect(number(rewrite)).toBe(2)
})

const view = (image: Images) => calculate(image, 3)
function imported(n: number, last: string): Images {
  const picture = `---\ndescription: Rules\n---\n- [global] Check <!-- id: ${id}; by: human; n: ${n}; since: 2026-08-10; last: ${last} -->\n`
  return { log: undefined, picture }
}

function history(seed: number) {
  let state = seed
  function next(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * n)
  }
  const exact = seed % 2 === 0
  let high = next(6),
    acknowledged = false
  const devices = Array.from({ length: 2 + next(2) }, () => ({
    image: imported(high, item.last),
    known: new Set<string>(),
  }))
  const open = new Set<string>()
  for (let step = 0; step < 12; step++) {
    const local = devices[next(devices.length)]
    const remote = devices[next(devices.length)]
    const clock = today + next(4) * 86400000 - 1000
    const action = next(exact ? 4 : 5)
    if (action === 4) {
      const n = next(10)
      high = Math.max(high, n)
      local.image = union(local.image, local.image, imported(n, new Date(clock + 1000).toISOString().slice(0, 10)))
    } else if (action === 3) {
      local.image = union(local.image, remote.image, local.image)
      for (const key of remote.known) local.known.add(key)
    } else if (action === 2) {
      const change = decideCommand(view(local.image).ops, { op: "ack", id }, clock)
      local.image = renderChange(local.image, change)
      acknowledged = true
      for (const key of local.known) open.delete(key)
      expect(view(local.image).rows[0]?.n, "p2 seed " + seed).toBe(0)
    } else {
      const messageId = String(step)
      const msg = { op: "breach", id, source: { sessionId: "s", messageId }, sentAt: clock } as const
      local.image = renderChange(local.image, decideMessage(view(local.image).ops, msg, policy))
      local.known.add(messageId)
      open.add(messageId)
    }
  }
  const finish = (copies: typeof devices) => {
    const result = copies.map((d) => d.image).reduce((a, b) => union(a, b, a))
    return view(renderChange(result, { ops: [] })).rows[0]?.n
  }
  const n = finish(devices)
  expect(finish(devices.toReversed()), "p1 seed " + seed).toBe(n)
  if (n === undefined) throw Error("Missing rule in seed " + seed)
  if (!acknowledged) expect(n, "p3 seed " + seed).toBeGreaterThanOrEqual(high)
  expect(n, "p4 seed " + seed).toBeLessThanOrEqual(high + open.size)
  if (exact) expect(n, "p5 seed " + seed).toBe((acknowledged ? 0 : high) + open.size)
}

test("H3c five count promises across partial exchanges", () => {
  // given
  const seeds = [2, 5, 6, 16, 29, 53, 78, 90, ...Array.from({ length: 32 }, (_, i) => 100 + i)]
  // when / then
  for (const seed of seeds) history(seed)
})
