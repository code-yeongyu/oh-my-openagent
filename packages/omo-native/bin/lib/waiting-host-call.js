import { execFile } from "node:child_process"

// A wait must leave the event loop free for cancellation. Resolve on child
// close, not when we send the signal: the caller must not inherit a live CLI.
/** @param {{remaining: () => number, signal?: AbortSignal}} wait */
export function waitingHostCall(args, env, { remaining, signal }) {
  const expired = { exitCode: 1, timedOut: true, stdout: "", stderr: "" }
  if (remaining() <= 0 || signal?.aborted) return Promise.resolve(expired)
  return new Promise((resolve) => {
    let timer
    let interrupted = false
    const child = execFile(
      process.execPath,
      args,
      { env, windowsHide: true, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", interrupt)
        if (interrupted || remaining() <= 0) return resolve(expired)
        const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : 1
        resolve({ exitCode, stdout, stderr })
      },
    )
    function interrupt() {
      interrupted = true
      child.kill("SIGKILL")
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
    function arm() {
      const left = remaining()
      if (left <= 0 || signal?.aborted) return interrupt()
      timer = setTimeout(arm, Math.min(left, 2_147_483_647))
    }
    child.stdin?.end()
    signal?.addEventListener("abort", interrupt, { once: true })
    arm()
  })
}
