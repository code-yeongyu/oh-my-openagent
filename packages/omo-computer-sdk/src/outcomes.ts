import { cancelled, type EngineTransportError, NOT_SENT, UNCERTAIN } from "./errors.ts"
import { isStepResult, refusal, type Reply } from "./replies.ts"
import { isInput } from "./steps.ts"

/** How a call ends when its caller still waits for it. */
export function outcome(line: Reply) {
  return line.kind === "result" ? { value: line.result } : { error: refusal(line) }
}

/** A late reply never completes a cancelled call. It only says what the call did before it stopped. */
export function cancelledWithReply(method: string, line: Reply, signal: AbortSignal | undefined): EngineTransportError {
  if (line.kind === "refusal") {
    const { disposition, report, delivered } = refusal(line)
    return cancelled(signal, report?.disposition ?? disposition ?? UNCERTAIN, report, delivered)
  }
  if (isInput(method)) {
    const report = isStepResult(method, line.result) ? line.result : null
    return report && "disposition" in report
      ? cancelled(signal, report.disposition, report)
      : cancelled(signal, UNCERTAIN)
  }
  if (method !== "apps.get") return cancelled(signal, NOT_SENT)
  if (!isStepResult(method, line.result) || !line.result || !("launch" in line.result)) {
    return cancelled(signal, isStepResult(method, line.result) ? NOT_SENT : UNCERTAIN)
  }
  const { launch } = line.result
  return cancelled(signal, launch?.disposition ?? NOT_SENT, launch)
}
