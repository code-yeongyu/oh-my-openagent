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

const NOTICES = {
  user_stopped:
    "Computer use stays stopped where you stopped it, also after an update of the app. Write to the agent to let it go on.",
  identity_changed:
    "An app is no longer the one you allowed: its code has changed, for example with an update. Allow it again if you trust it.",
} as const

const isNoticed = (reason: unknown): reason is keyof typeof NOTICES =>
  typeof reason === "string" && Object.hasOwn(NOTICES, reason)

/** Tells the user why the agent is refused, where only they can change it: each cause once in a run. */
export class RefusalNotices {
  readonly #tell: (message: string) => void
  readonly #told = new Set<keyof typeof NOTICES>()

  constructor(tell: (message: string) => void) {
    this.#tell = tell
  }

  see(receipt: CallReceipt): void {
    if (!("failure" in receipt) || receipt.failure.code !== "ControlRequired") return
    const { reason } = receipt.failure
    if (!isNoticed(reason) || this.#told.has(reason)) return
    this.#told.add(reason)
    this.#tell(NOTICES[reason])
  }

  runEnded(): void {
    this.#told.clear()
  }
}
