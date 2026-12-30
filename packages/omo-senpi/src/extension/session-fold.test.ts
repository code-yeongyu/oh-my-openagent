import { expect, test } from "bun:test"
import { SessionManager } from "@code-yeongyu/senpi"

import { sessionFold } from "./session-fold"

const countOf = (customType: string) => ({
  initial: () => 0,
  add: (count: number, entry: unknown) =>
    typeof entry === "object" && entry !== null && Reflect.get(entry, "customType") === customType ? count + 1 : count,
})
const firstMarkers = sessionFold(countOf("fold-test:first"))
const secondMarkers = sessionFold(countOf("fold-test:second"))

function countingReads(manager: SessionManager) {
  const reducers = new Set<unknown>()
  let wholeReads = 0
  const view = {
    reduceHistory: (reducer: Parameters<SessionManager["reduceHistory"]>[0]) => {
      reducers.add(reducer)
      return manager.reduceHistory(reducer)
    },
    getEntries: () => {
      wholeReads += 1
      return manager.getEntries()
    },
  }
  return { view, reads: () => reducers.size + wholeReads }
}

test("#given two components with their own records #when both read a session #then the history is folded once and later records are seen", async () => {
  const manager = SessionManager.inMemory()
  manager.appendCustomEntry("fold-test:first", {})
  manager.appendCustomEntry("fold-test:second", {})
  manager.appendCustomEntry("fold-test:second", {})
  const { view, reads } = countingReads(manager)

  expect(await firstMarkers(view)).toBe(1)
  expect(await secondMarkers(view)).toBe(2)
  manager.appendCustomEntry("fold-test:first", {})
  expect(await firstMarkers(view)).toBe(2)
  expect(reads()).toBe(1)
})

test("#given a component created after a session was folded #when it reads that session #then it still gets its own records", async () => {
  const manager = SessionManager.inMemory()
  manager.appendCustomEntry("fold-test:late", {})
  const { view } = countingReads(manager)
  expect(await firstMarkers(view)).toBe(0)

  const lateMarkers = sessionFold(countOf("fold-test:late"))
  expect(await lateMarkers(view)).toBe(1)
})

test("#given a host without history reads #when a component asks #then there is no answer", async () => {
  expect(await firstMarkers({})).toBeUndefined()
})
