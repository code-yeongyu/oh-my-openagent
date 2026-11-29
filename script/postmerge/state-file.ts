// The watcher's store port (#15542): one JSON file, replaced atomically (write a sibling, then rename), so a crash
// mid-write leaves the previous state. A file that does not parse is an error, never an empty queue.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { emptyState, type Finished, type Running, type WatcherState } from "./queue.ts"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === "string"
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString)

function isRunning(value: unknown): value is Running {
  return isRecord(value) && isString(value["sha"]) && isString(value["box"]) && typeof value["startedAt"] === "number"
}

function isFinished(value: unknown): value is Finished {
  return (
    isRecord(value) &&
    isString(value["sha"]) &&
    ["success", "failure", "error"].includes(String(value["verdict"])) &&
    isString(value["description"]) &&
    (value["targetUrl"] === null || isString(value["targetUrl"])) &&
    typeof value["at"] === "number"
  )
}

export function parseState(text: string): WatcherState {
  const value: unknown = JSON.parse(text)
  if (
    !isRecord(value) ||
    !(value["lastSeen"] === null || isString(value["lastSeen"])) ||
    !isStrings(value["queue"]) ||
    !Array.isArray(value["running"]) ||
    !value["running"].every(isRunning) ||
    !Array.isArray(value["finished"]) ||
    !value["finished"].every(isFinished) ||
    !isRecord(value["reported"]) ||
    !Object.values(value["reported"]).every(isString)
  ) {
    throw new Error("the watcher state file does not hold a watcher state")
  }
  return {
    lastSeen: value["lastSeen"],
    queue: value["queue"],
    running: value["running"],
    finished: value["finished"],
    reported: Object.fromEntries(
      Object.entries(value["reported"]).filter((entry): entry is [string, string] => isString(entry[1])),
    ),
  }
}

export function createStateFile(path: string) {
  return {
    async load(): Promise<WatcherState> {
      return existsSync(path) ? parseState(readFileSync(path, "utf8")) : emptyState
    },
    async save(state: WatcherState) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(`${path}.next`, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 })
      renameSync(`${path}.next`, path)
    },
  }
}
