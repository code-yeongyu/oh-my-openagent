// SIGHUP (terminal closed) and SIGTERM are deliberate stops, not crashes. Once the listener is gone the signal is raised
// again so the process still ends the way it would have without it. Every /new, /resume and reload registers the
// feedback component again, and senpi's Node loader evaluates a fresh module copy for each of them, so the one listener
// pair lives on globalThis: a pair per generation or per module copy would pin each retired generation for the life of
// the process. The pair runs the latest generation's marker removal, which holds the marker's path and nothing else.

type StopSignal = "SIGHUP" | "SIGTERM"

type StopSignalWatch = {
  stop: (() => void) | undefined
  readonly listeners: Readonly<Record<StopSignal, () => void>>
}

const WATCH_KEY = Symbol.for("omo.feedback.stop-signals.v1")

function processWatch(): StopSignalWatch {
  const existing: unknown = Reflect.get(globalThis, WATCH_KEY)
  if (typeof existing === "object" && existing !== null) return existing as StopSignalWatch
  const watch: StopSignalWatch = {
    stop: undefined,
    listeners: { SIGHUP: () => stopOn(watch, "SIGHUP"), SIGTERM: () => stopOn(watch, "SIGTERM") },
  }
  Reflect.set(globalThis, WATCH_KEY, watch)
  return watch
}

function stopOn(watch: StopSignalWatch, signal: StopSignal): void {
  watch.stop?.()
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
}

export function watchProcessStopSignals(stop: () => void): void {
  const watch = processWatch()
  watch.stop = stop
  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    const listener = watch.listeners[signal]
    if (!process.listeners(signal).includes(listener)) process.once(signal, listener)
  }
}
