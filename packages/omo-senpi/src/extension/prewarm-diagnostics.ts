import { z } from "zod"
import type { ComponentLogger, SenpiExtensionAPI } from "./types"
import { createSettleObservers } from "./settle-observers"

interface HandlerRegistration {
  readonly component: string
  readonly source: string
  readonly previewSafe: boolean
}

const prewarmEntry = z.object({ type: z.literal("custom"), customType: z.literal("prompt-cache-prewarm") })

const skippedEntry = z.object({
  type: z.literal("custom"),
  customType: z.literal("prompt-cache-prewarm"),
  data: z.object({ phase: z.literal("skipped"), reason: z.string() }),
})

const hint = "A before_agent_start handler without previewSafe blocks the prompt-cache prewarm."

interface PrewarmRecord {
  readonly position: number
  readonly skippedReason?: string
}

interface PrewarmHistory {
  count: number
  readonly records: PrewarmRecord[]
}

// Module-level, so the engine memoizes its fold per session: the history is read once per load and every later
// lifecycle edge folds only the entries appended since (#15434). Most sessions never get a prewarm entry, so a
// scan that re-read the history until it found one re-parsed the whole transcript on every turn.
const prewarmHistory = {
  initial: (): PrewarmHistory => ({ count: 0, records: [] }),
  add: (state: PrewarmHistory, entry: unknown): PrewarmHistory => {
    const position = state.count++
    if (!prewarmEntry.safeParse(entry).success) return state
    const skipped = skippedEntry.safeParse(entry)
    state.records.push(skipped.success ? { position, skippedReason: skipped.data.data.reason } : { position })
    return state
  },
}

/** Per-composition ownership survives late registrations through each component's retained API. */
export function createPrewarmDiagnostics(pi: SenpiExtensionAPI, logger: ComponentLogger) {
  const settles = createSettleObservers(pi, logger)
  const registrations: HandlerRegistration[] = []
  const warnedSessions = new Set<string>()
  // Senpi runs the prewarm once per session start. The entry count at session_start marks where this start's
  // record can appear; once a record past it has been read, the session is not scanned again until it restarts.
  const startCounts = new Map<string, number>()
  const settledSessions = new Set<string>()

  const observe = async (_event: unknown, context?: unknown): Promise<void> => {
    const session = sessionOf(context)
    if (session === undefined || warnedSessions.has(session.id) || settledSessions.has(session.id)) return
    // A host without the memoized fold gets no diagnostic: reading the whole history instead is the cost it avoids.
    if (typeof session.reduceHistory !== "function") return
    const startCount = startCounts.get(session.id) ?? 0
    let records: readonly PrewarmRecord[]
    try {
      const history: unknown = await Reflect.apply(session.reduceHistory, session.manager, [prewarmHistory])
      if (!isPrewarmHistory(history)) return
      records = history.records
    } catch (error: unknown) {
      // A diagnostic never fails the lifecycle event it observes; the next edge reads again.
      logger.debug?.("omo-senpi prompt-cache prewarm diagnostic read failed", {
        sessionId: session.id,
        error: error instanceof Error ? error.name : String(error),
      })
      return
    }
    const skipped = records.find((record) => record.skippedReason !== undefined)
    if (skipped !== undefined) {
      warnedSessions.add(session.id)
      logger.warn(`omo-senpi prompt-cache prewarm skipped. ${hint}`, {
        sessionId: session.id,
        reason: skipped.skippedReason,
        handlers: registrations.filter(({ previewSafe }) => !previewSafe),
      })
      return
    }
    if (records.some((record) => record.position >= startCount)) settledSessions.add(session.id)
  }

  // Senpi arms prewarm at session_start and runs it on the first draft activity.
  // Read the recorded result at lifecycle edges after that work, never by polling.
  pi.on("session_start", (_event: unknown, context?: unknown) => {
    const session = sessionOf(context)
    if (session === undefined) return
    settledSessions.delete(session.id)
    const count: unknown =
      typeof session.getEntryCount === "function" ? Reflect.apply(session.getEntryCount, session.manager, []) : 0
    startCounts.set(session.id, typeof count === "number" && Number.isFinite(count) ? count : 0)
  })
  pi.on("resources_discover", observe)
  pi.on("agent_start", observe)
  pi.on("agent_end", observe)
  pi.on("session_shutdown", observe)

  return {
    forComponent(component: string): SenpiExtensionAPI {
      const on: SenpiExtensionAPI["on"] = function on(event, handler, options) {
        if (event === "before_agent_start") {
          const error = new Error()
          Error.captureStackTrace(error, on)
          const registration = {
            component,
            source: error.stack?.split("\n")[1]?.trim() ?? component,
            previewSafe: options?.previewSafe === true,
          }
          registrations.push(registration)
          if (!registration.previewSafe) {
            logger.warn(`omo-senpi unsafe before_agent_start registration. ${hint}`, registration)
          }
        }
        pi.on(
          event,
          event === "agent_settled" && options?.settleDelivery !== true
            ? settles.wrap(component, options?.hookLabel ?? "onSettled", handler)
            : handler,
          options,
        )
      }
      return new Proxy(pi, {
        get(target, property) {
          if (property === "on") return on
          const value: unknown = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  }
}

function sessionOf(
  context: unknown,
):
  | { readonly id: string; readonly manager: object; readonly reduceHistory: unknown; readonly getEntryCount: unknown }
  | undefined {
  if (typeof context !== "object" || context === null) return undefined
  const manager: unknown = Reflect.get(context, "sessionManager")
  if (typeof manager !== "object" || manager === null) return undefined
  const getSessionId: unknown = Reflect.get(manager, "getSessionId")
  if (typeof getSessionId !== "function") return undefined
  const id: unknown = Reflect.apply(getSessionId, manager, [])
  if (typeof id !== "string") return undefined
  return {
    id,
    manager,
    reduceHistory: Reflect.get(manager, "reduceHistory"),
    getEntryCount: Reflect.get(manager, "getEntryCount"),
  }
}

function isPrewarmHistory(value: unknown): value is PrewarmHistory {
  return typeof value === "object" && value !== null && Array.isArray(Reflect.get(value, "records"))
}
