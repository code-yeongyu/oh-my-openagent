import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { TranscriptJournal } from "./store"

const SECOND = 1_000
const HOUR = 3_600 * SECOND
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const row = (id: number) => ({
  kind: "assistant" as const,
  text: `text ${id}`,
  captured_at: "2027-01-04T00:00:00.000Z",
  source_line_id: `line-${id}`,
  source_message_id: `message-${id}`,
})

test.each([
  { name: "five failures", failures: 5, ownFault: true, wait: 80 * SECOND },
  { name: "six failures in a row", failures: 6, ownFault: true, wait: 6 * HOUR },
  { name: "nine failures in a row", failures: 9, ownFault: true, wait: 6 * HOUR },
  { name: "nine times a dirty memory folder", failures: 9, ownFault: false, wait: 300 * SECOND },
  { name: "four failures after a success", failures: 8, ownFault: true, successBefore: 4, wait: 40 * SECOND },
])("a conversation with $name waits as long as it should", async ({ failures, ownFault, successBefore, wait }) => {
  const journalDir = await mkdtemp(join(tmpdir(), "journal-backoff-"))
  roots.push(journalDir)
  let now = Date.parse("2027-01-04T00:00:00.000Z")
  const journal = new TranscriptJournal({ journalDir, now: () => new Date(now) })
  await journal.append([row(1), row(2)])
  let waited = 0
  for (let failure = 0; failure < failures; failure++) {
    if (failure === successBefore) {
      const snapshot = await journal.captureReflectionSnapshot()
      if (snapshot === null) throw new Error("nothing to reflect on")
      await journal.finalizeReflection(snapshot, true)
      await journal.append([row(100)])
    }
    await journal.recordReflectionFailure(ownFault)
    waited = Date.parse((await journal.getState()).next_eligible_at ?? "") - now
    now += waited
  }
  expect(waited).toBe(wait)
})
