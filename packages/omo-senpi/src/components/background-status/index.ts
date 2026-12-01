import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { backgroundStatusText, createBackgroundTrackerState, trackEntry, type BackgroundTrackerState } from "./tracker"

export const BACKGROUND_STATUS_KEY = "  omo-background"

type Rec = Record<string, unknown>

const isRecord = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value)

interface SessionTracker {
  state: BackgroundTrackerState
  scanned: number
}

interface BackgroundStatusUi {
  setStatus(key: string, text: string | undefined): void
}

function uiFromContext(value: unknown): BackgroundStatusUi | undefined {
  if (!isRecord(value)) return undefined
  const ui = value["ui"]
  if (!isRecord(ui)) return undefined
  const setStatus = ui["setStatus"]
  if (typeof setStatus !== "function") return undefined
  return {
    setStatus(key, text) {
      Reflect.apply(setStatus, ui, [key, text])
    },
  }
}

function branchOf(eventCtx: unknown): unknown[] | undefined {
  if (!isRecord(eventCtx)) return undefined
  const manager = eventCtx["sessionManager"]
  if (!isRecord(manager)) return undefined
  const getBranch = manager["getBranch"]
  if (typeof getBranch !== "function") return undefined
  const branch = Reflect.apply(getBranch, manager, [])
  return Array.isArray(branch) ? branch : undefined
}

function sessionKeyOf(eventCtx: unknown): string {
  if (!isRecord(eventCtx)) return "anonymous"
  const manager = eventCtx["sessionManager"]
  if (!isRecord(manager)) return "anonymous"
  const getSessionId = manager["getSessionId"]
  if (typeof getSessionId !== "function") return "anonymous"
  const id = Reflect.apply(getSessionId, manager, [])
  return typeof id === "string" && id.length > 0 ? id : "anonymous"
}

export function createBackgroundStatusComponent(): OmoSenpiComponent {
  return {
    name: "background-status",
    register(pi: SenpiExtensionAPI, _ctx: ComponentContext): void {
      const trackers = new Map<string, SessionTracker>()
      const trackerOf = (eventCtx: unknown): SessionTracker => {
        const key = sessionKeyOf(eventCtx)
        const existing = trackers.get(key)
        if (existing !== undefined) return existing
        const created: SessionTracker = { state: createBackgroundTrackerState(), scanned: 0 }
        trackers.set(key, created)
        return created
      }
      const publish = (_payload: unknown, eventCtx: unknown): undefined => {
        const tracker = trackerOf(eventCtx)
        const branch = branchOf(eventCtx)
        if (branch !== undefined) {
          // A compacted branch rewrites entries behind any cursor: rebuild from
          // scratch so a shorter branch never leaves stale live ids counted.
          if (branch.length < tracker.scanned) {
            tracker.state = createBackgroundTrackerState()
            tracker.scanned = 0
          }
          for (const entry of branch.slice(tracker.scanned)) trackEntry(tracker.state, entry)
          tracker.scanned = branch.length
        }
        const ui = uiFromContext(eventCtx)
        if (ui !== undefined) {
          const text = backgroundStatusText(tracker.state.live.size)
          ui.setStatus(BACKGROUND_STATUS_KEY, text === "" ? undefined : text)
        }
        return undefined
      }
      pi.on("session_start", publish)
      pi.on("agent_before_settle", publish)
      pi.on("agent_settled", publish)
    },
  }
}
