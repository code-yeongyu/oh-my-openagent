import type { createComputerTools } from "@oh-my-opencode/omo-computer-tool"

export type CallReceipt = Awaited<ReturnType<ReturnType<typeof createComputerTools>["dispatch"]>>

/** Whether the user stopped the agent, with Escape or in an app, while or before this call ran. */
export function userStopped(receipt: CallReceipt): boolean {
  return "failure" in receipt && receipt.failure.reason === "user_stopped"
}

/**
 * Whether an approved call to the whole screen shows that the user took the screen back. The engine may have seen it
 * between two calls; then it only says that the approval no longer counts.
 */
export function tookScreenBack(receipt: CallReceipt): boolean {
  if (!("failure" in receipt)) return false
  const { code, reason } = receipt.failure
  return code === "UserIntervened" || (code === "ControlRequired" && reason === null)
}

/** For the agent. Part of the call may have been sent; the receipt says so beside this. */
export const STOPPED_BY_USER =
  "The user stopped computer use here. It stays stopped until they write a new message, and one they wrote while it was stopping does not count. Say what is left to do, and ask them to write again to let it go on."

const NOTICES = {
  user_stopped:
    "Computer use stays stopped where you stopped it, also after an update of the app. Send a new message to let it go on. One you sent while it was stopping does not count.",
  identity_changed:
    "An app is no longer the one you allowed: its code has changed, for example with an update. Allow it again if you trust it.",
} as const

const isNoticed = (reason: unknown): reason is keyof typeof NOTICES =>
  typeof reason === "string" && Object.hasOwn(NOTICES, reason)

/** What the agent reads. The engine's own words for a refusal are only its code. */
export function explained(receipt: CallReceipt): CallReceipt {
  if (!("failure" in receipt) || !userStopped(receipt)) return receipt
  return { ...receipt, failure: { ...receipt.failure, message: STOPPED_BY_USER } }
}

/**
 * Tells the user why the agent is refused, where only they can change it: each cause once in a run, and a stop again
 * after every message, because a message the engine did not get looks to them like one that let it go on.
 */
export class RefusalNotices {
  readonly #tell: (message: string) => void
  readonly #told = new Set<keyof typeof NOTICES>()

  constructor(tell: (message: string) => void) {
    this.#tell = tell
  }

  see(receipt: CallReceipt): void {
    if (!("failure" in receipt)) return
    const { code, reason } = receipt.failure
    if (code !== "ControlRequired" && code !== "COMPUTER_NOT_ALLOWED") return
    if (!isNoticed(reason) || this.#told.has(reason)) return
    this.#told.add(reason)
    this.#tell(NOTICES[reason])
  }

  userWrote(): void {
    this.#told.delete("user_stopped")
  }

  runEnded(): void {
    this.#told.clear()
  }
}
