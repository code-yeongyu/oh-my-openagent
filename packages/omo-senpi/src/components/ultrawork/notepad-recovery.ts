import { existsSync } from "node:fs"

// The ultrawork directive has the agent create its notepad with
// `mktemp -t ulw-$(date +%Y%m%d-%H%M%S).XXXXXX.md` and, after a compaction, re-read
// "the notepad" first. The directive is static text, so the per-run path lived only
// in the transcript, and a compaction summary that dropped it left the agent unable
// to find its own notepad (senpi#8800). A compaction shortens the model's context,
// not the session branch: the tool result that printed the path is still on it. So
// after every accepted compaction the newest such path on this session's branch is
// handed back to the model in a hidden notice. Reading the branch, rather than
// watching tool results, adds no hook and survives reloads and resumes.

export const NOTEPAD_NOTICE_TYPE = "omo-ultrawork:notepad-notice"

// GNU mktemp fills the XXXXXX in place; BSD/macOS `mktemp -t` keeps the template
// literally and appends its own `.XXXXXXXX`, so both shapes are accepted, under a POSIX or a Windows (`C:\...`) root.
const NOTEPAD_PATH =
  /(?:[A-Za-z]:)?[\\/](?:[^\s'"`<>|;,()\\/]+[\\/])*ulw-\d{8}-\d{6}\.[A-Za-z0-9]+\.md(?:\.[A-Za-z0-9]+)?(?![^\s'"`<>|;,()])/g

function lastNotepadPathIn(text: string): string | undefined {
  const matches = text.match(NOTEPAD_PATH)
  return matches === null ? undefined : matches[matches.length - 1]
}

export async function latestNotepadOnBranch(eventCtx: unknown): Promise<string | undefined> {
  if (!isRecord(eventCtx) || !isRecord(eventCtx["sessionManager"])) return undefined
  const manager = eventCtx["sessionManager"]
  // getBranch() answers from the latest compaction window once senpi trims its mirror (senpi#3519), which drops the
  // tool result that printed the path; getFullBranch() reads the whole persisted path. Older hosts lack it.
  const read = ["getFullBranch", "getBranch", "getEntries"]
    .map((name) => manager[name])
    .find((fn) => typeof fn === "function")
  if (typeof read !== "function") return undefined
  const entries: unknown = await Reflect.apply(read, manager, [])
  if (!Array.isArray(entries)) return undefined
  for (let index = entries.length - 1; index >= 0; index--) {
    const path = lastNotepadPathIn(toolResultText(entries[index]))
    if (path !== undefined) return path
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

function toolResultText(entry: unknown): string {
  if (!isRecord(entry) || entry["type"] !== "message" || !isRecord(entry["message"])) return ""
  const message = entry["message"]
  if (message["role"] !== "toolResult" || message["isError"] === true || !Array.isArray(message["content"])) return ""
  return message["content"]
    .map((block: unknown) =>
      isRecord(block) && block["type"] === "text" && typeof block["text"] === "string" ? block["text"] : "",
    )
    .join("\n")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
