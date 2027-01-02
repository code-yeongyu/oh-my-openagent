import type { ComputerHostContext } from "@oh-my-opencode/senpi-desktop-tool/registration"

/** Fires `onTimeout` after `timeoutMs`; the return cancels it. Injected so tests never wait on a clock. */
export type ControlTimeoutScheduler = (onTimeout: () => void, timeoutMs: number) => () => void

export interface UserQuestion {
  readonly title: string
  readonly body: string
}

type Confirm = NonNullable<NonNullable<ComputerHostContext["ui"]>["confirm"]>

/** How this session asks its user, or `undefined` when it has no screen to ask on. */
export function confirmOf(context: ComputerHostContext | undefined): Confirm | undefined {
  return context?.hasUI === false ? undefined : context?.ui?.confirm
}

const realScheduler: ControlTimeoutScheduler = (onTimeout, timeoutMs) => {
  const timer = setTimeout(onTimeout, timeoutMs)
  return () => clearTimeout(timer)
}

/**
 * One yes or no from the user. No answer in time, an abort and a dialog that fails in any way are all a no. Work that
 * has ended opens no dialog.
 */
export function askUser(
  confirm: Confirm,
  { title, body }: UserQuestion,
  {
    signal,
    timeoutMs,
    scheduleTimeout = realScheduler,
  }: { readonly signal: AbortSignal; readonly timeoutMs: number; readonly scheduleTimeout?: ControlTimeoutScheduler },
): Promise<boolean> {
  // An abort that came before is not told again, so the dialog would stay until its deadline.
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const settle = (approved: boolean): void => {
      if (settled) return
      settled = true
      cancelTimeout()
      signal.removeEventListener("abort", onAbort)
      resolve(approved)
    }
    const onAbort = (): void => settle(false)
    const cancelTimeout = scheduleTimeout(() => settle(false), timeoutMs)
    signal.addEventListener("abort", onAbort, { once: true })
    // The host's own timeout is passed through too, so an RPC client's pending dialog is cleared and
    // a desktop client can show the deadline; the local timer still bounds a host that ignores it.
    Promise.try(() => confirm(title, body, { signal, timeout: timeoutMs })).then(
      (approved) => settle(approved === true),
      () => settle(false),
    )
  })
}
