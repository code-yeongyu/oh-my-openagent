import { existsSync, watch, type FSWatcher } from "node:fs"
import { basename, dirname } from "node:path"

import type { StoreExtensionResult } from "./store-extensions"

export type SessionAwait = {
  /** `<dirname(store file)>/<wakeDir>/<await_request_id>`: the connector touches it after its completion commits. */
  readonly file: string
  readonly timeoutMs: number
  readonly status: () => Promise<StoreExtensionResult<unknown>>
  readonly expire: () => Promise<StoreExtensionResult<unknown>>
  /** The caller stopped waiting (an SDK call's signal or deadline): the wait ends unresolved, and the request is not expired. */
  readonly abort?: AbortSignal
  /** Test seam (the store's `_test.onAwaitArmed`): called once, when the watch is armed and a status read answered not final, just before the first wait. */
  readonly onArmed?: () => void
  /** Test seam: replaces `fs.watch`, so a test can model a watch that drops every event. */
  readonly watch?: typeof watch
}

/** A status or expire call that throws (the worker exited mid-call, a reopen hit the lock-wait bound) answers like a refusal, so it never ends the wait early. */
async function settle(read: () => Promise<StoreExtensionResult<unknown>>): Promise<StoreExtensionResult<unknown>> {
  try {
    return await read()
  } catch (error) {
    return {
      kind: "refused",
      code: "extension_operation_failed",
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/** Only a status the op itself reports as not `pending` is final; a refused status call never is. */
function final(result: StoreExtensionResult<unknown>): boolean {
  if (result.kind !== "ok") return false
  const value = result.value
  return !(typeof value === "object" && value !== null && (value as { readonly status?: unknown }).status === "pending")
}

function unresolved(id: string, why: string): StoreExtensionResult<unknown> {
  return {
    kind: "refused",
    code: "await_unresolved",
    message: `The request ${id} has no final status: ${why}. It may still complete; read its status again before retrying, so a retry does not repeat it.`,
  }
}

/** The deadline: `expire`, then one final `status`. Anything but a final status is `await_unresolved`, never a plain failure. */
async function expireAndRead(request: SessionAwait): Promise<StoreExtensionResult<unknown>> {
  const id = basename(request.file)
  const expired = await settle(request.expire)
  if (expired.kind !== "ok") return unresolved(id, `expiring it was refused (${expired.code}: ${expired.message})`)
  const last = await settle(request.status)
  if (final(last)) return last
  return unresolved(
    id,
    last.kind === "ok"
      ? "its status still reads pending after it was expired"
      : `its status after expiry was refused (${last.code}: ${last.message})`,
  )
}

/**
 * Waits for a session op's await without polling. The watch on the wake file and its directory is
 * armed FIRST, then `status` runs once (a completion that landed before the watch is caught here),
 * then every wake re-checks `status`. Only a final status ends the wait: a refused status call (the
 * lock held past its bound, a failed import) keeps waiting. At `timeoutMs`, `expire` runs and then
 * `status` once more, so an open that completes during the expiry still returns as opened. A missing
 * wake directory means no connector has started, so nothing can complete the request: it expires at
 * once instead of making the caller wait `timeoutMs`. A watch can drop an event (macOS starts its
 * FSEvents stream asynchronously, so a touch right after arming may never be reported), so while
 * waiting the wake file's existence is also checked every `WAKE_FILE_RECHECK_MS`: the file is unique
 * to the request and written only after its completion commits, so its presence is a wake that a
 * dropped event cannot lose. It wakes the waiter once; after that only the watch and the deadline do.
 */
export const WAKE_FILE_RECHECK_MS = 1_000

export async function awaitSessionRequest(request: SessionAwait): Promise<StoreExtensionResult<unknown>> {
  let woken = false
  let sawWakeFile = false
  const wakeFileArrived = (): boolean => {
    if (sawWakeFile || !existsSync(request.file)) return false
    sawWakeFile = true
    return true
  }
  let wake: (() => void) | undefined
  const signal = (): void => {
    woken = true
    wake?.()
  }
  const aborted = (): boolean => request.abort?.aborted === true
  const stopped = (): StoreExtensionResult<unknown> =>
    unresolved(basename(request.file), "the caller stopped waiting before it had one")
  if (aborted()) return stopped()
  if (!existsSync(dirname(request.file))) {
    const current = await settle(request.status)
    if (final(current)) return current
    return aborted() ? stopped() : await expireAndRead(request)
  }
  const name = basename(request.file)
  const watchers: FSWatcher[] = []
  for (const [path, only] of [
    [dirname(request.file), name],
    [request.file, undefined],
  ] as const) {
    try {
      const watcher = (request.watch ?? watch)(path, (_event, filename) => {
        if (only === undefined || filename === null || String(filename) === only) signal()
      })
      watcher.on("error", () => undefined)
      watchers.push(watcher)
    } catch {
      // Not there yet: the other watch, or the deadline, covers it.
    }
  }
  const deadline = Date.now() + request.timeoutMs
  let announced = false
  try {
    for (;;) {
      woken = false
      const current = await settle(request.status)
      if (final(current)) return current
      if (aborted()) return stopped()
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      if (woken) continue
      const arrived = await new Promise<boolean>((resolve) => {
        if (woken || wakeFileArrived()) {
          resolve(true)
          return
        }
        const done = (value: boolean): void => {
          clearTimeout(timer)
          clearInterval(recheck)
          request.abort?.removeEventListener("abort", onAbort)
          resolve(value)
        }
        const onAbort = (): void => done(false)
        const timer = setTimeout(() => done(false), remaining)
        const recheck = setInterval(
          () => {
            if (wakeFileArrived()) done(true)
          },
          Math.min(WAKE_FILE_RECHECK_MS, remaining),
        )
        wake = () => done(true)
        request.abort?.addEventListener("abort", onAbort, { once: true })
        if (aborted()) {
          done(false)
          return
        }
        if (!announced) {
          announced = true
          request.onArmed?.()
        }
      })
      wake = undefined
      if (aborted()) return stopped()
      if (!arrived) break
    }
    return await expireAndRead(request)
  } finally {
    for (const watcher of watchers) watcher.close()
  }
}
