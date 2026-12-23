export function scheduleDeferredStartupCheck(runCheck: () => void, delayMs: number = 5000): () => void {
  const timeout = setTimeout(runCheck, delayMs)
  timeout.unref?.()
  return () => {
    clearTimeout(timeout)
  }
}
