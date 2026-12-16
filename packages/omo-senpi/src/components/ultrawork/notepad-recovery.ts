import { existsSync } from "node:fs"

// The ultrawork directive has the agent create its notepad with
// `mktemp -t ulw-$(date +%Y%m%d-%H%M%S).XXXXXX.md` and, after a compaction, re-read
// "the notepad" first. The directive is static text, so the per-run path lived only
// in the transcript, and a compaction summary that dropped it left the agent unable
// to find its own notepad (senpi#8800). This module keeps that path as session
// state: it is read from the tool result that printed it, persisted as a custom
// session entry (so it survives reloads and resumes), and handed back to the model
// in a hidden notice after every accepted compaction.

export const NOTEPAD_ENTRY_TYPE = "omo-ultrawork:notepad"
export const NOTEPAD_NOTICE_TYPE = "omo-ultrawork:notepad-notice"

// GNU mktemp fills the XXXXXX in place; BSD/macOS `mktemp -t` keeps the template
// literally and appends its own `.XXXXXXXX`, so both shapes are accepted, under a POSIX or a Windows (`C:\...`) root.
const NOTEPAD_PATH =
  /(?:[A-Za-z]:)?[\\/](?:[^\s'"`<>|;,()\\/]+[\\/])*ulw-\d{8}-\d{6}\.[A-Za-z0-9]+\.md(?:\.[A-Za-z0-9]+)?(?![^\s'"`<>|;,()])/g

export interface NotepadRecord {
  readonly version: 1
  readonly path: string
}

export function lastNotepadPathIn(text: string): string | undefined {
  const matches = text.match(NOTEPAD_PATH)
  return matches === null ? undefined : matches[matches.length - 1]
}

export function toolResultText(payload: unknown): string {
  if (!isRecord(payload) || payload["isError"] === true || !Array.isArray(payload["content"])) return ""
  return payload["content"]
    .map((block: unknown) =>
      isRecord(block) && block["type"] === "text" && typeof block["text"] === "string" ? block["text"] : "",
    )
    .join("\n")
}

export function isNotepadRecord(value: unknown): value is NotepadRecord {
  return isRecord(value) && value["version"] === 1 && typeof value["path"] === "string" && value["path"].length > 0
}

export async function latestPersistedNotepad(eventCtx: unknown): Promise<string | undefined> {
  if (!isRecord(eventCtx) || !isRecord(eventCtx["sessionManager"])) return undefined
  const manager = eventCtx["sessionManager"]
  const read = typeof manager["getBranch"] === "function" ? manager["getBranch"] : manager["getEntries"]
  if (typeof read !== "function") return undefined
  const entries: unknown = await Reflect.apply(read, manager, [])
  if (!Array.isArray(entries)) return undefined
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry: unknown = entries[index]
    if (!isRecord(entry) || entry["type"] !== "custom" || entry["customType"] !== NOTEPAD_ENTRY_TYPE) continue
    if (isNotepadRecord(entry["data"])) return entry["data"].path
  }
  return undefined
}

/**
 * The post-compaction notice. A recorded file that no longer exists is reported as
 * stale instead of pointed at, and no other `ulw-*.md` is ever offered in its place:
 * the newest such file can belong to an overlapping session.
 */
export function notepadNotice(path: string, exists: (path: string) => boolean = existsSync): string {
  const body = exists(path)
    ? `Context was compacted. This session's ultrawork notepad is ${path} - re-read the whole file before any other action, resume from its "## Now" section, and keep appending to this same file.`
    : `Context was compacted. This session's ultrawork notepad was ${path}, but that file no longer exists, so its contents are lost. Do not substitute another ulw-*.md file (it may belong to a different session); create a new notepad, record what you can recover from the conversation, and continue there.`
  return `<omo-ultrawork-notepad>${body}</omo-ultrawork-notepad>`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
