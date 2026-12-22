// How a leg of the background-open check is judged. The samples come from outside the engine: the front process as
// Launch Services names it to another tool, once every half second.

export const SAMPLES_AFTER = 12
export const SAMPLE_EVERY_MS = 500

export type Gate = {
  readonly platform: string
  readonly runnerEnvironment: string | undefined
  readonly qaSession: string | undefined
  readonly image: string | undefined
}

/** Why this machine may not run the check; it starts, closes and activates real applications. */
export function refusalToRun(gate: Gate): string | null {
  if (gate.platform !== "darwin") return `platform is ${gate.platform}, not darwin`
  if (gate.runnerEnvironment !== "github-hosted" && gate.qaSession !== "1")
    return "needs RUNNER_ENVIRONMENT=github-hosted or OMO_COMPUTER_QA_SESSION=1"
  if (!gate.image) return "PROBE_IMAGE does not name the system"
  return null
}

/** The process id in `lsappinfo info -only pid <asn>`; null when it names none. */
export function pidIn(info: string): number | null {
  const pid = /"pid"\s*=\s*(\d+)/.exec(info)?.[1]
  return pid === undefined ? null : Number(pid)
}

export type Answer = Readonly<Record<string, unknown>>

export type Leg = {
  /** The application the user works in. */
  readonly origin: number
  /** The application that was opened, by its process afterwards. */
  readonly target: number
  /** The front process while the call ran, and after it. Null where it could not be read. */
  readonly during: readonly (number | null)[]
  readonly after: readonly (number | null)[]
  readonly answer: Answer
}

export type Verdict = { readonly verdict: "PASS" | "FAIL" | "UNMEASURED"; readonly why: string }

type Judge = (leg: Leg) => string | null

const appeared: Judge = ({ answer, target }) =>
  answer.result === "appeared" && answer.pid === target && Number.isInteger(answer.window)
    ? null
    : "the answer names no window of the application"

const needsUser: Judge = ({ answer }) =>
  answer.result === "refused" && answer.reason === "launch_needs_user" ? null : "not refused with launch_needs_user"

const stayedBehind: Judge = ({ origin, during, after }) =>
  [...during, ...after].every((pid) => pid === origin) ? null : "the front application changed"

const cameForward: Judge = ({ target, after }) =>
  after.includes(target) ? null : "the activating route left no trace in the samples"

const LEGS = {
  "launch-background": [appeared, stayedBehind],
  "reopen-background": [appeared, stayedBehind],
  "no-menu-path": [needsUser, stayedBehind],
  // The same samples have to catch a route that activates, or the legs above prove nothing.
  "activating-control": [cameForward],
} as const satisfies Record<string, readonly Judge[]>

export type LegName = keyof typeof LEGS
export const APP_OPEN_LEGS: readonly string[] = Object.keys(LEGS)

export function judge(name: LegName, leg: Leg): Verdict {
  if (leg.after.length !== SAMPLES_AFTER) {
    return { verdict: "UNMEASURED", why: `${leg.after.length} samples, not ${SAMPLES_AFTER}` }
  }
  if ([...leg.during, ...leg.after].includes(null)) return { verdict: "UNMEASURED", why: "a sample could not be read" }
  if (leg.origin === leg.target) return { verdict: "UNMEASURED", why: "the user already worked in the application" }
  const faults = LEGS[name].map((rule) => rule(leg)).filter((fault) => fault !== null)
  return faults.length === 0 ? { verdict: "PASS", why: "" } : { verdict: "FAIL", why: faults.join("; ") }
}
