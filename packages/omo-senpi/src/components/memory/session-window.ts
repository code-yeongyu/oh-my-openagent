// Bounded view of the parent session branch for the recall watcher.
//
// Every prompt, tool call, tool result and settle reads the session. A resumed session keeps its message
// bodies in the session file, so reading the whole branch re-parses every message; the watcher instead
// keeps only the facts it uses and folds the entries appended since its last look. A branch switch, a
// compaction or a reload starts over. The newest entry is re-read on every look because it may still be
// streaming, and a read the session overtook is repeated until its answer is the present branch.

import {
  assistantTurn,
  judgeTurn,
  RECALL_TEXT_WINDOW,
  userText,
  type RecallTranscriptTurn,
} from "./recall-session-read"
import { RECALL_PATH_ENTRY_WINDOW } from "./recall-transcript-mentions"

export type NewestAssistant = { readonly index: number; readonly text: string }

/** The branch facts the Kibitzer event stream reads on every hook. */
export interface BranchPosition {
  /** Number of entries on the branch: the event cursor and the session_entries base. */
  readonly cursor: number
  readonly newestAssistant: NewestAssistant | undefined
}

/** Bounded facts of the branch the watcher uses. Never the branch, never an unbounded list. */
export interface SessionWindow extends BranchPosition {
  readonly id: string
  /** Newest-first user texts, at most RECALL_TEXT_WINDOW. */
  readonly userTexts: readonly string[]
  /** Oldest-first user and assistant turns, at most RECALL_TEXT_WINDOW. */
  readonly judgeTranscript: readonly RecallTranscriptTurn[]
  /** The last RECALL_PATH_ENTRY_WINDOW branch entries, oldest first, image data dropped; the newest entry is always fresh. */
  readonly mentionWindow: readonly unknown[]
}

/** Reads the branch on demand for the sidecar's session_entries tool; never retained. */
export type SessionBranchReader = () => Promise<readonly unknown[]>

interface Settled {
  /** Entries folded into the facts; the tail is the branch entry right after them. */
  readonly folded: number
  readonly newestAssistant: NewestAssistant | undefined
  readonly userTexts: readonly string[]
  readonly judgeTranscript: readonly RecallTranscriptTurn[]
  readonly mentionWindow: readonly unknown[]
}

type Position = { readonly sessionId: string; readonly leafId: string | null; readonly entryCount: number }

type Known = { readonly position: Position; readonly settled: Settled; readonly tail: unknown | undefined }

type Memory = { readonly generation: number; readonly known?: Known }

interface IncrementalReader {
  readonly getLeafId: () => string | null
  readonly getEntryCount: () => number
  readonly getEntry: (id: string) => Promise<unknown>
}

interface SessionSource {
  readonly id: string
  readonly manager: object
  readonly getBranch: () => Promise<readonly unknown[]>
  readonly incremental: IncrementalReader | undefined
}

const EMPTY_SETTLED: Settled = {
  folded: 0,
  newestAssistant: undefined,
  userTexts: [],
  judgeTranscript: [],
  mentionWindow: [],
}

// Keyed by the live session manager, so every session of a shared host has its own facts and a disposed
// manager's facts go with it. A reload or tree move keeps the manager, so the hooks forget it explicitly.
const remembered = new WeakMap<object, Memory>()

function memoryOf(key: object): Memory {
  return remembered.get(key) ?? { generation: 0 }
}

function generationOf(key: object): number {
  return remembered.get(key)?.generation ?? 0
}

/** A reload or tree move keeps the session manager, so its remembered facts are dropped here. */
export function forgetSessionWindow(eventCtx: unknown): void {
  const manager = sessionManagerOf(eventCtx)
  if (manager === undefined) return
  remembered.set(manager, { generation: generationOf(manager) + 1 })
}

/** The branch reader the sidecar's session_entries tool asks; the hook captures it while its ctx is alive. */
export function sessionBranchReader(eventCtx: unknown): SessionBranchReader | undefined {
  return sessionSourceOf(eventCtx)?.getBranch
}

/** The bounded facts of a branch as the full-branch readers see them: full reads and test fixtures. */
export function sessionWindowOf(id: string, entries: readonly unknown[]): SessionWindow {
  return viewOf(id, foldBranch({ sessionId: id, leafId: null, entryCount: entries.length }, entries))
}

/**
 * The watcher's read: the bounded facts of the present branch. On a manager with the incremental API it
 * reads only the entries appended since the last look and the newest leaf; a compaction, branch switch or
 * reload reads the branch once and starts the facts over.
 */
export async function readSessionWindow(eventCtx: unknown): Promise<SessionWindow | undefined> {
  const source = sessionSourceOf(eventCtx)
  if (source === undefined) return undefined
  const reader = source.incremental
  if (reader === undefined) return sessionWindowOf(source.id, await source.getBranch())
  let before = memoryOf(source.manager).known
  for (;;) {
    const generation = generationOf(source.manager)
    let answer = await incrementalAnswer(source, reader, before)
    if (answer === undefined) {
      const position = positionOf(source, reader)
      const entries = await source.getBranch()
      if (!samePosition(position, positionOf(source, reader))) {
        before = undefined
        continue
      }
      answer = foldBranch(position, entries)
    }
    if (generationOf(source.manager) !== generation) {
      before = memoryOf(source.manager).known
      continue
    }
    before = answer
    if (samePosition(answer.position, positionOf(source, reader))) {
      remembered.set(source.manager, { generation, known: answer })
      return viewOf(source.id, answer)
    }
  }
}

async function incrementalAnswer(
  source: SessionSource,
  reader: IncrementalReader,
  before: Known | undefined,
): Promise<Known | undefined> {
  if (before === undefined) return undefined
  const position = positionOf(source, reader)
  const appended = await appendedSince(reader, before.position, position)
  if (appended === undefined) return undefined
  if (appended.length === 0) {
    if (before.tail === undefined) return { position, settled: before.settled, tail: undefined }
    const fresh = await leafEntry(reader, position.leafId)
    return fresh === undefined ? undefined : { position, settled: before.settled, tail: fresh }
  }
  let settled = before.settled
  if (before.tail !== undefined) {
    const finalTail = await leafEntry(reader, before.position.leafId)
    if (finalTail === undefined) return undefined
    settled = foldEntry(settled, finalTail, settled.folded)
  }
  for (const entry of appended.slice(0, -1)) settled = foldEntry(settled, entry, settled.folded)
  return { position, settled, tail: withoutPictureData(appended.at(-1)) }
}

/** The entries between a remembered leaf and now, or undefined when the branch is not that one plus them. */
async function appendedSince(
  reader: IncrementalReader,
  before: Position,
  now: Position,
): Promise<readonly unknown[] | undefined> {
  const added = now.entryCount - before.entryCount
  if (before.sessionId !== now.sessionId || added < 0) return undefined
  const appended: unknown[] = []
  let id = now.leafId
  while (id !== before.leafId) {
    if (id === null || appended.length === added) return undefined
    const entry = await reader.getEntry(id)
    if (!isRecord(entry) || entry.type === "compaction") return undefined
    appended.push(entry)
    id = typeof entry.parentId === "string" ? entry.parentId : null
  }
  return appended.length === added ? appended.reverse() : undefined
}

async function leafEntry(reader: IncrementalReader, leafId: string | null): Promise<unknown | undefined> {
  if (leafId === null) return undefined
  const entry = await reader.getEntry(leafId)
  return isRecord(entry) ? entry : undefined
}

function foldBranch(position: Position, entries: readonly unknown[]): Known {
  let settled = EMPTY_SETTLED
  for (let index = 0; index < entries.length - 1; index += 1) settled = foldEntry(settled, entries[index], index)
  return { position, settled, tail: withoutPictureData(entries.at(-1)) }
}

function foldEntry(settled: Settled, entry: unknown, index: number): Settled {
  const user = userText(entry)
  const turn = judgeTurn(entry)
  const assistant = assistantTurn(entry)
  return {
    folded: index + 1,
    newestAssistant: assistant === undefined ? settled.newestAssistant : { index, text: assistant },
    userTexts: user === undefined ? settled.userTexts : [user, ...settled.userTexts].slice(0, RECALL_TEXT_WINDOW),
    judgeTranscript:
      turn === undefined ? settled.judgeTranscript : [...settled.judgeTranscript, turn].slice(-RECALL_TEXT_WINDOW),
    mentionWindow: [...settled.mentionWindow, withoutPictureData(entry)].slice(-RECALL_PATH_ENTRY_WINDOW),
  }
}

function viewOf(id: string, known: Known): SessionWindow {
  const { settled, tail } = known
  const user = tail === undefined ? undefined : userText(tail)
  const turn = tail === undefined ? undefined : judgeTurn(tail)
  const assistant = tail === undefined ? undefined : assistantTurn(tail)
  const cursor = settled.folded + (tail === undefined ? 0 : 1)
  return {
    id,
    cursor,
    newestAssistant: assistant === undefined ? settled.newestAssistant : { index: cursor - 1, text: assistant },
    userTexts: user === undefined ? settled.userTexts : [user, ...settled.userTexts].slice(0, RECALL_TEXT_WINDOW),
    judgeTranscript:
      turn === undefined ? settled.judgeTranscript : [...settled.judgeTranscript, turn].slice(-RECALL_TEXT_WINDOW),
    mentionWindow:
      tail === undefined ? settled.mentionWindow : [...settled.mentionWindow, tail].slice(-RECALL_PATH_ENTRY_WINDOW),
  }
}

function positionOf(source: SessionSource, reader: IncrementalReader): Position {
  return { sessionId: source.id, leafId: reader.getLeafId(), entryCount: reader.getEntryCount() }
}

function samePosition(left: Position, right: Position): boolean {
  return left.sessionId === right.sessionId && left.leafId === right.leafId && left.entryCount === right.entryCount
}

function sessionManagerOf(eventCtx: unknown): Record<string, unknown> | undefined {
  if (!isRecord(eventCtx)) return undefined
  const manager = eventCtx.sessionManager
  return isRecord(manager) ? manager : undefined
}

function sessionSourceOf(eventCtx: unknown): SessionSource | undefined {
  const manager = sessionManagerOf(eventCtx)
  if (manager === undefined) return undefined
  const getSessionId = manager.getSessionId
  const getBranch = manager.getBranch
  if (typeof getSessionId !== "function" || typeof getBranch !== "function") return undefined
  const id: unknown = Reflect.apply(getSessionId, manager, [])
  if (typeof id !== "string" || id.length === 0) return undefined
  const getLeafId = manager.getLeafId
  const getEntryCount = manager.getEntryCount
  const getEntry = manager.getEntry
  const incremental: IncrementalReader | undefined =
    typeof getLeafId === "function" && typeof getEntryCount === "function" && typeof getEntry === "function"
      ? {
          getLeafId: () => {
            const leaf: unknown = Reflect.apply(getLeafId, manager, [])
            return typeof leaf === "string" ? leaf : null
          },
          getEntryCount: () => {
            const count: unknown = Reflect.apply(getEntryCount, manager, [])
            return typeof count === "number" ? count : -1
          },
          getEntry: async (entryId: string) => await Reflect.apply(getEntry, manager, [entryId]),
        }
      : undefined
  return {
    id,
    manager,
    getBranch: async () => {
      const entries: unknown = await Reflect.apply(getBranch, manager, [])
      return Array.isArray(entries) ? entries : []
    },
    incremental,
  }
}

// The mention search needs an entry's text, never its picture bytes: a stored copy drops the
// `data` of every image part in the message content, so the bytes neither sit in the window nor
// spell a corpus file name the search would count as a mention. The session's own entry is left
// untouched, and an entry with no image data is kept as it is.
function withoutPictureData(entry: unknown): unknown {
  if (!isRecord(entry) || !isRecord(entry.message) || !Array.isArray(entry.message.content)) return entry
  const content = entry.message.content
  if (!content.some((part) => isRecord(part) && part.type === "image" && "data" in part)) return entry
  return {
    ...entry,
    message: {
      ...entry.message,
      content: content.map((part) => {
        if (!isRecord(part) || part.type !== "image" || !("data" in part)) return part
        const { data: _data, ...rest } = part
        return rest
      }),
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
