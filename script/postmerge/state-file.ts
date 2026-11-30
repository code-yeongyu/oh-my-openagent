// The watcher's store port (#15542): one JSON file, replaced atomically (write a sibling, then rename), so a crash
// mid-write leaves the previous state. A file that does not parse is an error, never an empty queue.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { emptyState, type Finished, type PartResult, type Running, type WatcherState, type Work } from "./queue.ts"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === "string"
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const everyValue = <T>(value: unknown, check: (item: unknown) => item is T): value is Record<string, T> =>
  isRecord(value) && Object.values(value).every(check)

const isWork = (value: unknown): value is Work => isRecord(value) && isString(value["sha"]) && isNumber(value["part"])
const isRunning = (value: unknown): value is Running =>
  isWork(value) && isRecord(value) && isString(value["box"]) && isNumber(value["startedAt"])
const isPartResult = (value: unknown): value is PartResult =>
  isRecord(value) &&
  Array.isArray(value["failedSteps"]) &&
  value["failedSteps"].every(isString) &&
  isNumber(value["stepCount"]) &&
  isString(value["summary"])
const isFinished = (value: unknown): value is Finished =>
  isRecord(value) &&
  isString(value["sha"]) &&
  ["success", "failure", "error"].includes(String(value["verdict"])) &&
  isString(value["description"]) &&
  (value["targetUrl"] === null || isString(value["targetUrl"])) &&
  isNumber(value["queuedAt"]) &&
  isNumber(value["at"])
const isPartResults = (value: unknown): value is Record<string, PartResult> => everyValue(value, isPartResult)

export function parseState(text: string): WatcherState {
  const value: unknown = JSON.parse(text)
  if (
    !isRecord(value) ||
    !(value["lastSeen"] === null || isString(value["lastSeen"])) ||
    !isNumber(value["parts"]) ||
    !Array.isArray(value["queue"]) ||
    !value["queue"].every(isWork) ||
    !Array.isArray(value["running"]) ||
    !value["running"].every(isRunning) ||
    !everyValue(value["results"], isPartResults) ||
    !everyValue(value["queuedAt"], isNumber) ||
    !Array.isArray(value["finished"]) ||
    !value["finished"].every(isFinished) ||
    !everyValue(value["reported"], isString) ||
    !(value["covered"] === undefined || everyValue(value["covered"], isString)) ||
    !(value["pinned"] === undefined || (Array.isArray(value["pinned"]) && value["pinned"].every(isString)))
  ) {
    throw new Error("the watcher state file does not hold a watcher state")
  }
  return {
    lastSeen: value["lastSeen"],
    parts: value["parts"],
    queue: value["queue"],
    running: value["running"],
    results: value["results"],
    queuedAt: value["queuedAt"],
    finished: value["finished"],
    reported: value["reported"],
    // A state written before coalescing (#15542) has neither field.
    covered: value["covered"] ?? {},
    pinned: value["pinned"] ?? [],
  }
}

export function createStateFile(path: string, parts: number) {
  return {
    async load(): Promise<WatcherState> {
      return existsSync(path) ? parseState(readFileSync(path, "utf8")) : emptyState(parts)
    },
    async save(state: WatcherState) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(`${path}.next`, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 })
      renameSync(`${path}.next`, path)
    },
  }
}
