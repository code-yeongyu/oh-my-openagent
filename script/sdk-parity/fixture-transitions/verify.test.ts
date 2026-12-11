import { createHash } from "node:crypto"
import baseAddress from "./merge-base.json"
import legacy from "../../../packages/omo-senpi/src/components/thread/testing/shipped-surface.dev.json"
import ended from "../../../packages/omo-native/test/remote-session-verbs-ended.base.json"
import { expect, test } from "bun:test"
import { fixtureProblems, type Transition } from "./verify"
import records from "./declared.json"

const before = { answer: "old", sent: ["rename"] },
  after = { answer: "safe", sent: [] }
const row: Transition = { inventory: "legacy", id: "rename", before, after }
const check = (
  r: readonly Transition[],
  old: Record<string, unknown> = { rename: before },
  now: Record<string, unknown> = { rename: after },
) => fixtureProblems("legacy", old, now, r)
test("fixture changes bind both answers and effects, with no free case or crossing inventories", () => {
  expect(check([row])).toEqual([])
  expect(check([])).toEqual(["rename: undeclared change"])
  expect(check([{ ...row, inventory: "address" }])).toEqual(["rename: undeclared change"])
  expect(check([row, { ...row, id: "extra" }])).toEqual(["extra: fixture drift"])
  expect(check([row, row])).toEqual(["rename: duplicate"])
  expect(check([row], { rename: before }, { rename: before })).toEqual(["rename: no change"])
  expect(check([{ ...row, before: after }])).toEqual(["rename: wrong before"])
  expect(check([{ ...row, after: { ...after, sent: ["rename"] } }])).toEqual(["rename: wrong after"])
  expect(check([row], {}, { rename: after })).toEqual(["rename: fixture drift"])
  expect(check([row], { rename: before }, {})).toEqual(["rename: fixture drift"])
  expect(records.map((r) => r.inventory).sort()).toEqual([
    "address",
    ...Array(6).fill("ended-cli"),
    "legacy",
    "legacy",
    "legacy",
    "legacy",
    "legacy",
  ])
})

test("the original legacy, ended and merge-base address/effect captures have not drifted", () => {
  const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
  expect([fingerprint(legacy), fingerprint(ended), fingerprint(baseAddress)]).toEqual([
    "59f7139ae3ba085e70cde8984fa58206c7c6a6cb4c023a710079bcb8fbd91912",
    "3de83bb677d737f87ae05ab7c8c4e09e9ded6dab75db4916214d9cc7577c5e41",
    "0640a06d138280c2c9b07d910a34ba9984808a2376fa7311b16199b0272af2bb",
  ])
})
