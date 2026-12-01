// Footer status line for live background work (ST: none - UX request): counts the
// sessions, detached eval cells and monitor watchers whose start the transcript records
// but whose finish has not landed yet, so the bottom status row answers "is anything
// still running in the background?" without opening the transcript.

const BACKGROUND_ID = /\bID:\s*([\w-]+)/
const TERMINAL_DONE = /Background terminal session (\S+) finished:/
const DETACHED_DONE = /Detached eval cell (\S+) \(\w+\) (?:completed|failed)/
const WATCHER_DEAD = /\bwatcher (?:killed|timed_out)\b/
const BACKGROUND_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "monitor"])
const WAKE_TYPE = "omo-senpi:wake"
const TERMINAL_TYPE = "senpi-terminal:notification"
const CODEMODE_TYPE = "senpi-codemode:notification"
const MONITOR_TYPE = "senpi-monitor:notification"

type Rec = Record<string, unknown>

const isRecord = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value)
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const asString = (value: unknown): string => (typeof value === "string" ? value : "")

export function contentText(content: unknown): string {
  if (typeof content === "string") return content
  return asArray(content)
    .map((part) => (isRecord(part) && part["type"] === "text" ? asString(part["text"]) : ""))
    .join("\n")
}

export interface BackgroundTrackerState {
  readonly live: Set<string>
  readonly calls: Map<string, { name: string; args: Rec }>
}

export function createBackgroundTrackerState(): BackgroundTrackerState {
  return { live: new Set<string>(), calls: new Map() }
}

/** Text of the footer status line for a live count; the caller clears the line when none remain. */
export function backgroundStatusText(count: number): string {
  return count > 0 ? `⚙ ${count} background task${count === 1 ? "" : "s"}` : ""
}

function startBackgroundSession(state: BackgroundTrackerState, name: string, args: Rec, text: string): void {
  if (!BACKGROUND_TOOLS.has(name) || args["run_in_background"] !== true) return
  const id = BACKGROUND_ID.exec(text)?.[1]
  if (id !== undefined) state.live.add(id)
}

function detachedCells(state: BackgroundTrackerState, callId: string, details: unknown): void {
  const record = isRecord(details) ? details : {}
  for (const call of asArray(record["toolCalls"]).filter(isRecord)) {
    startBackgroundSession(state, asString(call["name"]), isRecord(call["args"]) ? call["args"] : {}, asString(call["resultPreview"]))
  }
  for (const cell of asArray(record["cells"]).filter(isRecord)) {
    const status = asString(cell["status"])
    if (status !== "complete" && status !== "error" && status !== "") state.live.add(callId)
  }
}

function notification(state: BackgroundTrackerState, customType: string, content: string, details: unknown): void {
  if (customType === WAKE_TYPE) {
    for (const item of asArray(details).filter(isRecord)) {
      const range = asArray(item["contentRange"])
      const start = typeof range[0] === "number" ? range[0] : 0
      const end = typeof range[1] === "number" ? range[1] : content.length
      notification(state, asString(item["customType"]), content.slice(start, end), item["details"])
    }
    return
  }
  if (customType === TERMINAL_TYPE) {
    const id = TERMINAL_DONE.exec(content)?.[1]
    if (id !== undefined) state.live.delete(id)
    return
  }
  if (customType === CODEMODE_TYPE) {
    const id = DETACHED_DONE.exec(content)?.[1]
    if (id !== undefined) state.live.delete(id)
    return
  }
  if (customType === MONITOR_TYPE && WATCHER_DEAD.test(content)) {
    for (const monitor of asArray(isRecord(details) ? details["monitors"] : undefined).filter(isRecord)) {
      const id = asString(monitor["id"])
      if (id !== "") state.live.delete(id)
    }
  }
}

/** Fold one transcript entry into the tracker state: starts add live ids, finishes clear them. */
export function trackEntry(state: BackgroundTrackerState, entry: unknown): void {
  if (!isRecord(entry)) return
  if (entry["type"] === "custom_message") {
    notification(state, asString(entry["customType"]), contentText(entry["content"]), entry["details"])
    return
  }
  const message = entry["message"]
  if (entry["type"] !== "message" || !isRecord(message)) return
  const role = asString(message["role"])
  if (role === "assistant") {
    for (const part of asArray(message["content"])) {
      if (isRecord(part) && part["type"] === "toolCall") {
        state.calls.set(asString(part["id"]), {
          name: asString(part["name"]),
          args: isRecord(part["arguments"]) ? part["arguments"] : {},
        })
      }
    }
    return
  }
  if (role === "toolResult") {
    const callId = asString(message["toolCallId"])
    const call = state.calls.get(callId)
    const name = asString(message["toolName"]) || call?.name || ""
    const args = call?.args ?? {}
    if (name === "eval") return detachedCells(state, callId, message["details"])
    startBackgroundSession(state, name, args, contentText(message["content"]))
  }
}
