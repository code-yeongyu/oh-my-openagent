import type { createComputerTools } from "@oh-my-opencode/omo-computer-tool"

import type { Stop } from "./run-question"

export type CallReceipt = Awaited<ReturnType<ReturnType<typeof createComputerTools>["dispatch"]>>

/** How the user stopped the agent, while or before this call ran. */
export function stopOf(receipt: CallReceipt): Stop | undefined {
  if (!("failure" in receipt)) return undefined
  const { code, reason } = receipt.failure
  if (code === "Suspended" || reason === "stop_key") return "stop_key"
  return reason === "user_stopped" || reason === "engine_lost" ? reason : undefined
}

/**
 * Why an approved call to the whole screen has to be the last one before the user writes. The engine may have seen them
 * take the screen back between two calls; then it only says that the approval no longer counts. One that ended without
 * an answer may have taken their stop with it.
 */
export function screenStopOf(receipt: CallReceipt): Stop | undefined {
  if (!("failure" in receipt)) return undefined
  const { code, reason, disposition } = receipt.failure
  if (code === "UserIntervened" || (code === "ControlRequired" && reason === null)) return "user_stopped"
  if (typeof disposition !== "object" || disposition === null || !("delivery" in disposition)) return undefined
  // An engine that still answers names a code of its own.
  return disposition.delivery === "delivery_uncertain" && code.startsWith("COMPUTER_") ? "engine_lost" : undefined
}

/** For the agent. Part of the call may have been sent; the receipt says so beside this. */
export const STOP_EXPLAINED: Readonly<Record<Stop, string>> = {
  user_stopped:
    "The user stopped computer use here. It stays stopped until they write a new message, and one they wrote while it was stopping does not count. Say what is left to do, and ask them to write again to let it go on.",
  engine_lost:
    "Computer use broke off while it had the user's screen, and they may have stopped it at that moment. It goes on in the foreground once they write a new message. Say what is left to do.",
  stop_key:
    "The user stopped computer use on this computer with the stop key. A new message does not start it again, and nothing you can do does: only the user can, with /computer on. Tell them so, and say what is left to do.",
}

type Notice = Stop | "identity_changed"

const NOTICES: Readonly<Record<Notice, string>> = {
  user_stopped:
    "Computer use stays stopped where you stopped it, also after an update of the app. Send a new message to let it go on. One you sent while it was stopping does not count.",
  engine_lost:
    "Computer use broke off while it had your screen. It does not take the screen again before you send a new message.",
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
 * Tells the user why the agent is refused, where only they can change it: a changed app once in a run, the stop key until
 * it is lifted, and any other stop again after every message, because one the engine did not get looks to them like one
 * that let it go on.
 */
export class RefusalNotices {
  readonly #tell: (message: string) => void
  readonly #told = new Set<Notice>()

  constructor(tell: (message: string) => void) {
    this.#tell = tell
  }

  see(receipt: CallReceipt): void {
    const notice = noticeOf(receipt)
    if (notice !== undefined) this.tell(notice)
  }

  tell(notice: Notice): void {
    if (this.#told.has(notice)) return
    this.#told.add(notice)
    this.#tell(NOTICES[notice])
  }

  userWrote(): void {
    this.#told.delete("user_stopped")
    this.#told.delete("engine_lost")
  }

  stopLifted(): void {
    this.#told.delete("stop_key")
  }

  /** A stop outlives the run, and so does what the user was told about it. */
  runEnded(): void {
    this.#told.delete("identity_changed")
  }
}
