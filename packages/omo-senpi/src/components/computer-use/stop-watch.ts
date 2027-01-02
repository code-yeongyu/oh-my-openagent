import { setTimeout } from "node:timers/promises"

/** The engine sends no word of its own when the user presses the stop key, so an open question asks it. */
const LOOK_EVERY_MS = 250

/** Calls `onStopped` when `isStopped` first says so, unless `signal` ends the watch before. */
export async function watchForStop(
  isStopped: () => Promise<boolean>,
  onStopped: () => void,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    if (await isStopped()) {
      if (!signal.aborted) onStopped()
      return
    }
    // It rejects only for the end of the watch, which the loop sees.
    await setTimeout(LOOK_EVERY_MS, undefined, { signal }).catch(() => undefined)
  }
}
