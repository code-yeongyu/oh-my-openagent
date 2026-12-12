// A test that waits on several events in turn reports only "timed out after N ms" when one of them never comes
// (#16580). A step trace records each awaited step with its start and end time and prints them, the pending one
// marked, when the test fails or is still running at a fraction of its cap. It never changes the test's budget.

type Step = { readonly name: string; readonly start: number; end?: number }

export type StepTrace = {
  /** Awaits `awaited`, recording `name` with its start and end, in milliseconds since the trace began. */
  readonly step: <T>(name: string, awaited: Promise<T>) => Promise<T>
  /** Runs the test body; prints the trace if it throws, and always stops the watchdog. */
  readonly run: (body: () => Promise<void>) => Promise<void>
}

export function createStepTrace(test: string, capMs: number, warnFraction = 0.5): StepTrace {
  const origin = performance.now()
  const steps: Step[] = []
  const since = () => Math.round(performance.now() - origin)
  const report = (why: string) => {
    const lines = steps.map(
      (step) => `  ${step.name}: ${step.start} ms -> ${step.end === undefined ? "PENDING" : `${step.end} ms`}`,
    )
    console.error(`[step-trace] ${test}: ${why} at ${since()} ms of a ${capMs} ms cap\n${lines.join("\n")}`)
  }
  const watchdog = setTimeout(
    () => report(`still running at ${Math.round(warnFraction * 100)}% of its cap`),
    capMs * warnFraction,
  )
  return {
    step: async (name, awaited) => {
      const step: Step = { name, start: since() }
      steps.push(step)
      const value = await awaited
      step.end = since()
      return value
    },
    run: async (body) => {
      try {
        await body()
      } catch (error) {
        report("failed")
        throw error
      } finally {
        clearTimeout(watchdog)
      }
    },
  }
}
