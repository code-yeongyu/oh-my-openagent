// Cooperative event-loop yield for multi-item sync loops (#16138).
// Uses setImmediate so timers, tool calls and lock-hold deadlines continue to fire between work slices
// when the sync engine runs on the CLI session thread, without stalling under fake timers.

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(resolve)
    else setTimeout(resolve, 0)
  })
}
