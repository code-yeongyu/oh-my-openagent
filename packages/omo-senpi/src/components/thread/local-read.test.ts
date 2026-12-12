import { expect, test } from "bun:test"
import { answerLocalPage } from "./local-read"
import { senpiProjector, sessionEntries } from "./thread-remote-entries-fixture"

test("the live holder touches only the leaf for a one-message window and binds a cursor to that leaf", async () => {
  const entries = sessionEntries(Array.from({ length: 2000 }, (_, i) => ({ role: "user", content: String(i) })))
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const touched: string[] = []
  let leaf = "e1999"
  const manager = {
    getSessionId: () => "peer",
    getLeafId: () => leaf,
    getEntry: async (id: string) => {
      touched.push(id)
      return byId.get(id)
    },
  }
  expect(await answerLocalPage(manager, { window: 1 }, senpiProjector)).toMatchObject({
    kind: "ok",
    messages: [{ content: "1999" }],
  })
  expect(touched).toEqual(["e1999"])
  const first = await answerLocalPage(manager, { window: 2, max_bytes: 1 }, senpiProjector)
  if (first.kind !== "ok" || first.next_cursor === null) throw new Error("missing cursor")
  const read = { cursor: first.next_cursor }
  expect(await answerLocalPage(manager, read, senpiProjector)).toMatchObject({ messages: [{ content: "1998" }] })
  leaf = "e1998"
  expect(await answerLocalPage(manager, read, senpiProjector)).toMatchObject({ error: { code: "cursor_stale" } })
})

test("a bookkeeping-only branch stops at a finite entry budget", async () => {
  let calls = 0
  const manager = {
    getSessionId: () => "peer",
    getLeafId: () => "0",
    getEntry: async (id: string) => ({ id, parentId: String(++calls), type: "custom" }),
  }
  expect(await answerLocalPage(manager, { window: 1 }, () => [])).toMatchObject({
    error: { code: "message_too_large", details: { reason: "transcript_too_large" } },
  })
  expect(calls).toBe(512)
})

test("a single oversized entry is refused before context projection", async () => {
  const manager = {
    getSessionId: () => "peer",
    getLeafId: () => "leaf",
    getEntry: async () => ({ id: "leaf", parentId: null, content: "x".repeat(5 * 1024 * 1024) }),
  }
  expect(
    await answerLocalPage(manager, { window: 1 }, () => {
      throw new Error("unexpected projection")
    }),
  ).toMatchObject({
    error: { code: "message_too_large", details: { reason: "transcript_too_large" } },
  })
})
