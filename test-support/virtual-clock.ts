// Virtual clock for pollers with an injectable `now`/`sleep`: sleep() advances the counter and yields a
// microtask instead of waiting, and `onSleep` keys state changes to virtual elapsed time (no wall-clock race).
export function createVirtualClock(onSleep?: (elapsedMs: number) => void): {
  now: () => number
  sleep: (ms: number) => Promise<void>
} {
  let currentMs = 0
  return {
    now: () => currentMs,
    sleep: async (ms: number) => {
      currentMs += ms
      onSleep?.(currentMs)
      await Promise.resolve()
    },
  }
}
