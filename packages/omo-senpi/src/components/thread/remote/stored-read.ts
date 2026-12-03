import { rowKey } from "@oh-my-opencode/thread-address-core"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import type { ReadableControl } from "../control/port"
import { entryReadWindow, selectEntryPage } from "../paged-reader"
import { outcomeFailure } from "./outcome"
import type { JsonObject, RemoteCommandOutcome, RemoteSessionRow, RemoteThreadSurface } from "./ports"
import { readContextTail } from "./transcript-tail"

const STORED_PAGE_MAX = 200
// The whole transcript (`getMessages`, a read from the first message) walks at most this many pages back.
const WHOLE_PAGES_MAX = 50

const idOf = (entry: JsonObject | undefined): string | undefined =>
  typeof entry?.["id"] === "string" ? entry["id"] : undefined

/**
 * #15119: a thread another device keeps only on disk (an ended row), read from its session file through that device's
 * stored read (`session.read_stored`, relay-daemon#1602): read-only, no attach and no reopen, so the read changes nothing
 * there. The pages feed the same projection a live paged read uses; the leaf is the file's last entry, as the engine
 * appends it. A device service that predates the stored read refuses `unsupported`, and the caller reopens instead.
 */
export function createStoredReadControl(remote: RemoteThreadSurface, row: RemoteSessionRow): ReadableControl {
  const { device, session_id: sessionId } = row
  const readStored = remote.sessions.readStored
  let leaf: string | null | undefined
  // The engine's get_entries as the stored read answers it: the newest `tail` before `before`, the file's last entry as
  // the leaf. A `since` page (a kept tail growing) never comes here: each read is a fresh port.
  const entriesPort = {
    sessionCommand: async (_device: string, _session: string, rpc: JsonObject): Promise<RemoteCommandOutcome> => {
      if (readStored === undefined || rpc["since"] !== undefined) return { kind: "refused", reason: "unsupported" }
      const tail = Math.min(typeof rpc["tail"] === "number" ? rpc["tail"] : STORED_PAGE_MAX, STORED_PAGE_MAX)
      const before = typeof rpc["before"] === "string" ? rpc["before"] : undefined
      const page = await readStored(device, sessionId, { tail, ...(before === undefined ? {} : { before }) })
      if (page.kind !== "ok") return page
      if (before === undefined) leaf = idOf(page.entries.at(-1)) ?? null
      const data = { entries: [...page.entries], hasMore: page.next_before !== null, leafId: leaf ?? null }
      return { kind: "ok", response: { data } }
    },
  }
  const tailOf = async (window?: number) => {
    const project = await remote.loadProjector?.().catch(() => undefined)
    if (project === undefined) return { kind: "unsupported" } as const
    return await readContextTail(entriesPort, device, sessionId, project, window)
  }
  return {
    thread_id: rowKey(row),
    device,
    title: escapeForDisplay(row.title),
    waitSettled: async () => ({ outcome: "ended", status: "ended", waited_ms: 0 }),
    readEntryPage: async (read) => {
      const tail = await tailOf(entryReadWindow(read))
      if (tail.kind === "unsupported") return tail
      if (tail.kind === "failed") return outcomeFailure(tail.outcome, device)
      return selectEntryPage(tail.tail, read)
    },
    getMessages: async () => {
      const tail = await tailOf(WHOLE_PAGES_MAX * STORED_PAGE_MAX)
      if (tail.kind === "ok") return tail.tail.messages
      throw new StoredReadUnavailable(tail.kind === "failed" ? outcomeFailure(tail.outcome, device).error.message : "")
    },
  }
}

class StoredReadUnavailable extends Error {
  constructor(detail: string) {
    super(`The stored session could not be read whole${detail === "" ? "" : `: ${detail}`}.`)
    this.name = "StoredReadUnavailable"
  }
}

/** `read` over the row's stored control, or undefined when that device service cannot answer the stored read. */
export async function readStoredThread<R>(
  remote: RemoteThreadSurface,
  row: RemoteSessionRow,
  read: (control: ReadableControl) => Promise<R>,
): Promise<R | undefined> {
  if (remote.sessions.readStored === undefined) return undefined
  try {
    return await read(createStoredReadControl(remote, row))
  } catch (error) {
    if (error instanceof StoredReadUnavailable) return undefined
    throw error
  }
}
