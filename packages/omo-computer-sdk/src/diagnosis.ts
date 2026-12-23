import { type EngineFields, isFields, type PermissionState } from "@oh-my-opencode/omo-computer-protocol"

const STATES: readonly unknown[] = ["Granted", "Denied", "Unknown"] satisfies PermissionState[]

export interface PermissionFact {
  readonly state: PermissionState
  /** Opens the pane of the system's settings where the user grants it. */
  readonly settingsUrl: string | null
  /** The grant counts only for an app that is started after it. */
  readonly needsRelaunch: boolean
}

/**
 * What an engine says of the computer it runs on. The names of faults stay as the engine sent them: one of another
 * release may know more of them than this host.
 */
export interface EngineFacts {
  readonly permissions: Readonly<Record<string, PermissionFact>>
  readonly consentFault: string | null
  readonly hostFaults: readonly string[]
  /** Why the user's stop key cannot be heard, `unknown` without a reason, or null while nothing is known against it. */
  readonly deafness: string | null
  /** The user stopped computer use with the stop key. */
  readonly isStopped: boolean
}

function permission(value: unknown): PermissionFact | null {
  if (!isFields(value) || !isState(value.state)) return null
  const { state, settingsUrl, relaunchRequired } = value
  return {
    state,
    settingsUrl: typeof settingsUrl === "string" ? settingsUrl : null,
    needsRelaunch: relaunchRequired === true,
  }
}

function isState(value: unknown): value is PermissionState {
  return STATES.includes(value)
}

function permissions(value: unknown): EngineFacts["permissions"] | null {
  if (value === undefined) return {}
  if (!isFields(value)) return null
  const entries = Object.entries(value).flatMap(([name, report]) => {
    const fact = permission(report)
    return fact === null ? [] : [[name, fact] as const]
  })
  return entries.length === Object.keys(value).length ? Object.fromEntries(entries) : null
}

/** Before the listener is armed nobody hears the key, and only a reason tells that nobody could. */
function deafnessOf({ kind, deaf, deafReason }: EngineFields, isArmed: boolean): string | null {
  if (typeof deafReason === "string") return deafReason
  return deaf === true || (isArmed && kind === "none") ? "unknown" : null
}

/** The facts in the reply to `diagnose`. Null when it has another shape. */
export function engineFacts(reply: unknown, isArmed: boolean): Omit<EngineFacts, "isStopped"> | null {
  if (!isFields(reply)) return null
  const { consentFault = null, hostFaults = [], stopPath = {} } = reply
  const grants = permissions(reply.permissions)
  if (grants === null || !isFields(stopPath)) return null
  if (consentFault !== null && typeof consentFault !== "string") return null
  if (!Array.isArray(hostFaults) || !hostFaults.every((fault) => typeof fault === "string")) return null
  return { permissions: grants, consentFault, hostFaults, deafness: deafnessOf(stopPath, isArmed) }
}

/**
 * The facts in the reply to `capabilities`, for an engine that measures nothing of its computer. Before a session the
 * engine answers with its older record, whose stop path is a fixed word that says nothing about the listener.
 */
export function capabilityFacts(reply: unknown, isArmed: boolean): Omit<EngineFacts, "isStopped"> | null {
  const isOlderRecord = isFields(reply) && typeof reply.stopPath === "string"
  return engineFacts(isOlderRecord ? { ...reply, stopPath: {} } : reply, isArmed)
}
