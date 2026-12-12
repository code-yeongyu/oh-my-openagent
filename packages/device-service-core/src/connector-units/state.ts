// omo#16610 acceptance 2: whatever goes wrong while one connector is installed, started or removed is that connector's
// row, named by the step it failed at, never a thrown error that stops the others.

export type StepFailed = {
  readonly state: "failed"
  readonly step: string
  readonly detail: string
}

export type ConnectorState =
  | { readonly id: string; readonly state: "running" }
  | { readonly id: string; readonly state: "missing"; readonly detail: string }
  | ({ readonly id: string } & StepFailed)

/** `absent`: there was nothing to stop or delete. A failed stop keeps the unit and the record, so a retry stops it. */
export type RemoveOutcome = { readonly state: "removed" | "absent" } | StepFailed

export const firstLine = (output: string): string => output.trim().split(/\r?\n/)[0] ?? ""

class StepError extends Error {
  constructor(
    readonly step: string,
    detail: string,
  ) {
    super(detail)
  }
}

/** Runs one step; a file error it throws or a command that cannot be run becomes that step's failure. */
export async function step<T>(name: string, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof StepError) throw error
    throw new StepError(name, error instanceof Error ? firstLine(error.message) : String(error))
  }
}

export const failedAt = (name: string, detail: string): never => {
  throw new StepError(name, detail)
}

/** The row for an error a step raised; anything else is not a step's failure and is thrown on. */
export function stepFailed(error: unknown): StepFailed {
  if (!(error instanceof StepError)) throw error
  return { state: "failed", step: error.step, detail: error.message }
}
