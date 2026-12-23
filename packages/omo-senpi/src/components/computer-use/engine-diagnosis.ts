import { type ChildEngine, type EngineFacts, EngineTransportError } from "@oh-my-opencode/omo-computer-sdk"

/** An engine that runs answers after the call it is in, and that one may take long. */
export const ANSWER_WITHIN_MS = 10_000

/** Why there is no engine to ask: a refusal of the locator, of the launch or of the engine itself. */
interface Refusal {
  readonly code: string
  readonly message: string
}

export type EngineAnswer = { readonly facts: EngineFacts } | { readonly refusal: Refusal }

const BUSY: Refusal = { code: "engine_busy", message: "The computer engine is busy with a call and did not answer." }

function isRefusal(error: unknown): error is Error & Refusal {
  return error instanceof Error && "code" in error && typeof error.code === "string"
}

/**
 * What the engine that runs says of its computer, else one that `probe` starts for the question alone. A missing or
 * refused engine is an answer as well; a caller that gives up and a defect still throw.
 */
export async function askEngine(
  signal: AbortSignal,
  running: Pick<ChildEngine, "diagnose"> | undefined,
  probe: (signal: AbortSignal) => Promise<EngineFacts>,
  limit: AbortSignal = AbortSignal.timeout(ANSWER_WITHIN_MS),
): Promise<EngineAnswer> {
  const either = AbortSignal.any([signal, limit])
  try {
    return { facts: await (running === undefined ? probe(either) : running.diagnose(either)) }
  } catch (error) {
    if (signal.aborted || !isRefusal(error)) throw error
    if (limit.aborted && error instanceof EngineTransportError) return { refusal: BUSY }
    return { refusal: { code: error.code, message: error.message } }
  }
}
