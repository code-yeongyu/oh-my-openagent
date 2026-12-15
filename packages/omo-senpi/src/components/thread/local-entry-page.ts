import { MAX_TRANSCRIPT_BYTES, transcriptTooLarge } from "./local-read-failure"
import { entryReadWindow, selectEntryPage, type EntryPageRead, type EntryRead } from "./paged-reader"
import { contextTail } from "./remote/context-tail"
import type { JsonObject } from "./remote/ports"
import { loadSenpiProjector } from "./remote/senpi-projector"
import type { ThreadTranscriptEntry } from "./reader"

const PAGE_BYTES = 512 * 1024
const MAX_PAGES = 8

/** Bound the whole walk, including sparse histories where the current leaf predates many bookkeeping pages. */
export async function localEntryPage(
  fetch: (request: JsonObject) => Promise<JsonObject>,
  read: EntryRead,
): Promise<EntryPageRead | { kind: "unsupported" }> {
  let entries: JsonObject[] = []
  let bytes = 0
  let leaf: string | null | undefined
  let project: Awaited<ReturnType<typeof loadSenpiProjector>> | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const before = entries[0]?.id
    const data = await fetch({ tail: 256, maxBytes: PAGE_BYTES, ...(before === undefined ? {} : { before }) })
    if (page === 0 && Object.keys(data).length === 0) return { kind: "unsupported" }
    if (!Array.isArray(data.entries) || !(typeof data.leafId === "string" || data.leafId === null))
      throw new Error("Invalid entry page")
    bytes += Buffer.byteLength(JSON.stringify(data.entries))
    if (bytes > MAX_TRANSCRIPT_BYTES) return { kind: "error", error: transcriptTooLarge() }
    if (page === 0) leaf = data.leafId
    entries = [...data.entries, ...entries]
    // A user message at the leaf starts a new turn and cannot have a later context edit or refusal.
    // Other roles require the engine projection, which can omit a refused exchange.
    if (read.window === 1 && !read.cursor && leaf) {
      const last = entries.find((entry) => entry.id === leaf)
      if (
        last?.type === "message" &&
        last.message &&
        typeof last.message === "object" &&
        "role" in last.message &&
        last.message.role === "user"
      )
        return selectEntryPage(
          {
            messages: [{ id: leaf + ":0", message: last.message as ThreadTranscriptEntry }],
            revision: leaf,
          },
          read,
        )
    }
    // A standalone CLI can lack the engine loader. Only the guarded legacy path is available there.
    project ??= await loadSenpiProjector().catch(() => undefined)
    if (!project) return { kind: "unsupported" }
    const status = contextTail(entries, leaf ?? null, data.hasMore !== true, project, entryReadWindow(read))
    if (status.kind === "closed") return selectEntryPage(status.tail, read)
    if (status.kind === "unanswerable" || typeof entries[0]?.id !== "string" || entries[0].id === before)
      throw new Error("Invalid entry history")
  }
  return { kind: "error", error: transcriptTooLarge() }
}
