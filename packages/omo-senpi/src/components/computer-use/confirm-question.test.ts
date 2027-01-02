import { expect, test } from "bun:test"

import { askUser } from "./confirm-question"

const QUESTION = { title: "May it?", body: "Only for this task." }

/** A user's dialog, and a deadline that only the test lets pass. */
function asking(confirm: Parameters<typeof askUser>[0], signal = new AbortController().signal) {
  const deadline = { isSet: false, isCancelled: false }
  const answer = askUser(confirm, QUESTION, {
    signal,
    timeoutMs: 1,
    scheduleTimeout: () => {
      deadline.isSet = true
      return () => void (deadline.isCancelled = true)
    },
  })
  return { answer, deadline }
}

test("work that has ended opens no dialog, and the answer is a no", async () => {
  const ended = new AbortController()
  ended.abort()
  let opened = 0
  const { answer, deadline } = asking(async () => {
    opened += 1
    return true
  }, ended.signal)
  expect(await answer).toBe(false)
  expect([opened, deadline.isSet]).toEqual([0, false])
})

const broken: readonly (readonly [string, Parameters<typeof askUser>[0]])[] = [
  [
    "throws at once",
    () => {
      throw new Error("no window")
    },
  ],
  ["fails later", () => Promise.reject(new Error("the window is gone"))],
]
test.each(broken)("a dialog that %s is a no, and leaves no deadline behind", async (_, confirm) => {
  const { answer, deadline } = asking(confirm)
  expect(await answer).toBe(false)
  expect(deadline.isCancelled).toBe(true)
})
