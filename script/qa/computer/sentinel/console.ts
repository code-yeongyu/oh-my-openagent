import { join } from "node:path"

// HID-level input may reach whichever login session holds the console, not the one that posted it. The native check
// that runs before every post is macos/console.swift; this is the one reading of the session facts it reports.

export const CONSOLE_SWIFT = join(import.meta.dir, "macos", "console.swift")

export type ConsoleFacts = {
  readonly readable: boolean
  readonly onConsole: boolean
  readonly loginDone: boolean
  readonly screenLocked: boolean
}

/** `mayBeDown` names each key or button whose press was posted and whose release was refused. */
export type ConsoleLoss = {
  readonly input: string
  readonly console: ConsoleFacts
  readonly mayBeDown: readonly string[]
}

export const isMayBeDown = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((name) => typeof name === "string")

export function isConsoleFacts(value: unknown): value is ConsoleFacts {
  return (
    typeof value === "object" &&
    value !== null &&
    "readable" in value &&
    typeof value.readable === "boolean" &&
    "onConsole" in value &&
    typeof value.onConsole === "boolean" &&
    "loginDone" in value &&
    typeof value.loginDone === "boolean" &&
    "screenLocked" in value &&
    typeof value.screenLocked === "boolean"
  )
}

export function offConsoleCause(facts: ConsoleFacts | undefined): string | undefined {
  if (!facts?.readable) return "its login session's state is unreadable"
  if (!facts.onConsole) return "its login session does not hold the console"
  if (!facts.loginDone) return "its login session has not finished logging in"
  if (facts.screenLocked) return "its login session's screen is locked"
  return undefined
}

export function describeLoss(loss: ConsoleLoss): string {
  const cause = offConsoleCause(loss.console) ?? "the helper gave no cause"
  const down = loss.mayBeDown.length === 0 ? "" : `; may still be down: ${loss.mayBeDown.join(", ")}`
  return `lost before a ${loss.input} post: ${cause}${down}`
}

export function consoleLossIn(report: unknown): ConsoleLoss | undefined {
  if (typeof report !== "object" || report === null) return undefined
  if (!("kind" in report) || report.kind !== "console_lost") return undefined
  if (!("input" in report) || typeof report.input !== "string") return undefined
  if (!("console" in report) || !isConsoleFacts(report.console)) return undefined
  if (!("mayBeDown" in report) || !isMayBeDown(report.mayBeDown)) return undefined
  return { input: report.input, console: report.console, mayBeDown: report.mayBeDown }
}

export class OffConsoleError extends Error {
  override readonly name = "OffConsoleError"

  constructor(cause: string) {
    super(`refusing to start: ${cause}; nothing was posted`)
  }
}

export class ConsoleLostError extends Error {
  override readonly name = "ConsoleLostError"

  constructor(loss: ConsoleLoss) {
    super(`console ${describeLoss(loss)}; no further input is posted`)
  }
}
