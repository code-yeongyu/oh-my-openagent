import { expect, test } from "bun:test"
import { localEntryPage } from "./local-entry-page"
import { localReadFailure } from "./local-read-failure"

test("a sparse history stops after eight pages even when the leaf remains out of range", async () => {
  let calls = 0
  const result = await localEntryPage(
    async (request) => {
      expect(request.before).toBe(calls === 0 ? undefined : String(calls))
      calls++
      return { entries: [{ id: String(calls), type: "custom" }], leafId: "remote-leaf", hasMore: true }
    },
    { window: 1 },
  )
  expect(result).toMatchObject({ kind: "error", error: { details: { reason: "transcript_too_large" } } })
  expect(calls).toBe(8)
})

test("a single oversized entry cannot bypass the aggregate byte limit", async () => {
  const result = await localEntryPage(
    async () => ({
      entries: [{ id: "last", type: "message", message: { role: "user", content: "x".repeat(4 * 1024 * 1024) } }],
      leafId: "last",
      hasMore: false,
    }),
    { window: 1 },
  )
  expect(result).toMatchObject({ kind: "error", error: { code: "message_too_large" } })
})

test("a multi-page read follows the active branch and keeps its window on continuation", async () => {
  const entry = (id: string, parentId: string | null) => ({
    id,
    parentId,
    type: "message",
    message: { role: "user", content: id, timestamp: 1 },
  })
  const fetch = async ({ before }: { before?: unknown }) =>
    before === undefined
      ? { entries: [entry("last", "first"), entry("other", "first")], leafId: "last", hasMore: true }
      : { entries: [entry("first", null)], leafId: "last", hasMore: false }
  const page = await localEntryPage(fetch, { window: 2, max_bytes: 1 })
  expect(page).toMatchObject({ kind: "ok", messages: [{ content: "last" }], truncated: true })
  if (page.kind !== "ok" || !page.next_cursor) throw new Error("missing continuation")
  expect(await localEntryPage(fetch, { cursor: page.next_cursor })).toMatchObject({
    kind: "ok",
    messages: [{ content: "first" }],
    truncated: false,
  })
})

test("local read timeouts and socket drops retain their reason", () => {
  expect(localReadFailure(new Error("thread RPC request timed out")).details?.reason).toBe("request_timeout")
  expect(localReadFailure(new Error("thread RPC connection closed before the response arrived")).details?.reason).toBe(
    "connection_closed",
  )
})

test("a retirement refusal on the wire matches a retired seat and socket codes remain classified", () => {
  expect(localReadFailure(Object.assign(new Error(), { code: "session_retired" })).code).toBe("target_retired")
  expect(localReadFailure(Object.assign(new Error(), { code: "ECONNRESET" })).details?.reason).toBe("ECONNRESET")
})
