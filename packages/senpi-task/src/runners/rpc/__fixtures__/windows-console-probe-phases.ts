import type { ChildProcess } from "node:child_process"
import { once } from "node:events"

import type { ProbeMode } from "./windows-console-probe-state"

export type PhaseDeadline = (ms: number) => AbortSignal

export type ProbeParentPhases<T> = {
  readonly parent: ChildProcess
  readonly mode: ProbeMode
  readonly stepTimeoutMs: number
  readonly ready: (signal: AbortSignal) => Promise<void>
  readonly inspect: () => T
  readonly stop: () => void
  readonly exitDetail: () => string
  readonly deadline?: PhaseDeadline
}

export type ProbeParentOutcome<T> = {
  readonly inspected: T
  readonly exitCode: number | null
}

type Readied<T> = { readonly inspected: T } | { readonly failure: unknown }

function abortion(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

/**
 * Drives one probe parent through its two phases, each on its own budget (#8323, #11028): `ready` counts from spawn,
 * `close` from the stop request, so a slow start-up never eats the shutdown budget. A ready failure stays the
 * reported failure even when the parent then also fails to close.
 */
export async function awaitProbeParent<T>(phases: ProbeParentPhases<T>): Promise<ProbeParentOutcome<T>> {
  const { parent, mode, stepTimeoutMs } = phases
  const deadline = phases.deadline ?? AbortSignal.timeout
  const spawnedAt = Date.now()
  const exit = once(parent, "close") as Promise<[number | null]>
  const phaseError = (label: string, budgetFrom: string, error: unknown): Error =>
    new Error(
      `windows console probe phase '${label}' (${mode}) failed within ${String(stepTimeoutMs)}ms of ${budgetFrom} ` +
        `(parent pid ${String(parent.pid)}, ${String(Date.now() - spawnedAt)}ms after spawn): ${String(error)}`,
      { cause: error },
    )

  let readied: Readied<T>
  try {
    const outcome = await Promise.race([
      phases.ready(deadline(stepTimeoutMs)).then(
        () => ({ kind: "ready" as const }),
        (error: unknown) => {
          throw phaseError("ready", "spawn", error)
        },
      ),
      exit.then(([code]) => ({ kind: "closed" as const, code })),
    ])
    if (outcome.kind === "closed") {
      throw new Error(`console host exited ${String(outcome.code)} before ready: ${phases.exitDetail()}`)
    }
    readied = { inspected: phases.inspect() }
  } catch (failure) {
    readied = { failure }
  }

  phases.stop()
  let exitCode: number | null
  try {
    ;[exitCode] = await Promise.race([exit, abortion(deadline(stepTimeoutMs))])
  } catch (error) {
    const closeFailure = phaseError("close", "the stop request", error)
    if ("failure" in readied) {
      throw new Error(`${String(readied.failure)}; then ${closeFailure.message}`, { cause: readied.failure })
    }
    throw closeFailure
  }
  if ("failure" in readied) throw readied.failure
  return { inspected: readied.inspected, exitCode }
}
