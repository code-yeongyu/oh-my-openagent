import type { Result, Scenario, SessionName } from "./scenario.ts"
import { resolveTool } from "./tools.ts"

export type Outcome =
  | { readonly kind: "ran"; readonly result: Result }
  | {
      readonly kind: "blocked"
      readonly scenario: string
      readonly reason: string
      /** The scenario runs under this session, so the set lacks it. */
      readonly owed: boolean
    }

export function owes(scenario: Scenario, session: SessionName): boolean {
  return scenario.sessions.includes(session)
}

/** Why `scenario` cannot run in this session, or undefined when it is admitted. */
export function admission(
  scenario: Scenario,
  session: SessionName,
  startFailure: string | undefined,
  present: (tool: string) => boolean = (tool) => resolveTool(tool) !== null,
): string | undefined {
  if (startFailure !== undefined) return `session ${session} did not start: ${startFailure}`
  if (!owes(scenario, session)) return `scenario ${scenario.name} does not run under ${session}`
  const missing = scenario.requires.filter((tool) => !present(tool))
  if (missing.length > 0) return `this host lacks ${missing.join(", ")}`
  return undefined
}

function count(outcomes: readonly Outcome[]): { pass: number; fail: number; blocked: number } {
  let pass = 0
  let fail = 0
  let blocked = 0
  for (const outcome of outcomes) {
    if (outcome.kind === "blocked") blocked += 1
    else if (outcome.result.verdict === "PASS") pass += 1
    else fail += 1
  }
  return { pass, fail, blocked }
}

export function setLine(session: SessionName, outcomes: readonly Outcome[]): string {
  const { pass, fail, blocked } = count(outcomes)
  return `SET linux/${session} pass=${pass} fail=${fail} blocked=${blocked}`
}

/** The exit of a set without a failure that lacks a scenario of its session, or in which nothing passed. */
export const BLOCKED_EXIT = 3

export function setExitCode(outcomes: readonly Outcome[]): number {
  const { pass, fail } = count(outcomes)
  if (fail > 0) return 1
  const lacks = outcomes.some((outcome) => outcome.kind === "blocked" && outcome.owed)
  return pass === 0 || lacks ? BLOCKED_EXIT : 0
}
