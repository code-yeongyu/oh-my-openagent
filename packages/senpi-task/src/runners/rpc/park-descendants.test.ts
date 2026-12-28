import { expect, test } from "bun:test"
import { parkDescendants } from "./park-descendants"

test("#given a child of a later root generation #when collecting after EOF #then the old owner cannot claim it", () => {
  const root = process.pid + 100
  const parents = new Map([
    [root + 1, root],
    [root + 2, root],
    [root + 3, root + 2],
  ])
  const selected = parkDescendants(
    root,
    1n,
    parents,
    (pid) => (pid === root + 1 ? 3n : 7n),
    () => parents,
    5n,
  )
  expect([...selected]).toEqual([[root + 1, 3n]])
})

test("#given a reused parent PID #when selecting park survivors #then stale and unreadable branches stay untouched", () => {
  const root = process.pid + 100
  const child = root + 1
  const parents = new Map([
    [child, root],
    [child + 1, child],
    [child + 2, root],
    [child + 3, child + 2],
    [child + 4, root],
    [child + 5, child + 4],
    [process.pid, root],
  ])
  const stamps = new Map([
    [child, 10n],
    [child + 1, 11n],
    [child + 2, 9n],
    [child + 3, 12n],
    [child + 5, 13n],
  ])
  const result = parkDescendants(
    root,
    10n,
    parents,
    (pid) => stamps.get(pid) ?? null,
    () => parents,
  )
  expect([...result]).toEqual([
    [child, 10n],
    [child + 1, 11n],
  ])
})

test("#given a changed edge or start stamp between samples #when parking #then neither replacement is selected", () => {
  const root = process.pid + 100
  const before = new Map([
    [root + 1, root],
    [root + 2, root + 1],
    [root + 3, root],
  ])
  const after = new Map(before).set(root + 1, root + 4)
  let replaced = false
  const selected = parkDescendants(
    root,
    1n,
    before,
    (pid) => (pid === root + 3 && replaced ? 7n : 3n),
    () => {
      replaced = true
      return after
    },
  )
  expect([...selected]).toEqual([])
})
