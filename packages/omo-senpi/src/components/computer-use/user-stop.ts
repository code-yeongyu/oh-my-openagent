import type { createComputerTools } from "@oh-my-opencode/omo-computer-tool"

import type { Stop } from "./run-question"

export type CallReceipt = Awaited<ReturnType<ReturnType<typeof createComputerTools>["dispatch"]>>

/** How the user stopped the agent, while or before this call ran. */
export function stopOf(receipt: CallReceipt): Stop | undefined {
  if (!("failure" in receipt)) return undefined
  const { code, reason } = receipt.failure
  if (code === "Suspended" || reason === "stop_key") return "stop_key"
  return reason === "user_stopped" ? reason : undefined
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
export const STOP_EXPLAINED: Readonly<Record<Stop, string>> = {
  user_stopped:
    "The user stopped computer use here. It stays stopped until they write a new message, and one they wrote while it was stopping does not count. Say what is left to do, and ask them to write again to let it go on.",
  stop_key:
    "The user stopped computer use on this computer with the stop key. A new message does not start it again, and nothing you can do does: only the user can, with /computer on. Tell them so, and say what is left to do.",
}

type Notice = Stop | "identity_changed"

const NOTICES: Readonly<Record<Notice, string>> = {
  user_stopped:
    "Computer use stays stopped where you stopped it, also after an update of the app. Send a new message to let it go on. One you sent while it was stopping does not count.",
  stop_key:
    "Computer use was stopped on this computer with the stop key. A new message does not start it again. Run /computer on when you want it back. The agent then has to ask again for what you had allowed.",
  identity_changed:
    "An app is no longer the one you allowed: its code has changed, for example with an update. Allow it again if you trust it.",
}

function noticeOf(receipt: CallReceipt): Notice | undefined {
  if ("failure" in receipt && receipt.failure.reason === "identity_changed") return "identity_changed"
  return stopOf(receipt)
}

/** What the agent reads. The engine's own words for a refusal are only its code. */
export function explained(receipt: CallReceipt): CallReceipt {
  const stop = stopOf(receipt)
  if (stop === undefined || !("failure" in receipt)) return receipt
  return { ...receipt, failure: { ...receipt.failure, message: STOP_EXPLAINED[stop] } }
}

/**
 * Tells the user why the agent is refused, where only they can change it: each cause once in a run, and a stop again
 * after every message, because a message the engine did not get looks to them like one that let it go on.
 */
export class RefusalNotices {
  readonly #tell: (message: string) => void
  readonly #told = new Set<Notice>()

  constructor(tell: (message: string) => void) {
    this.#tell = tell
  }

  see(receipt: CallReceipt): void {
    const notice = noticeOf(receipt)
    if (notice === undefined || this.#told.has(notice)) return
    this.#told.add(notice)
    this.#tell(NOTICES[notice])
  }

  userWrote(): void {
    this.#told.delete("user_stopped")
    this.#told.delete("stop_key")
  }

  stopLifted(): void {
    this.#told.delete("stop_key")
  }

  runEnded(): void {
    this.#told.clear()
  }
}
