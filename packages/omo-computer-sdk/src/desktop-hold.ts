import { isFields } from "@oh-my-opencode/omo-computer-protocol"

import type { EngineExit } from "./child-process.ts"
import type { Reply } from "./replies.ts"
import { isInput } from "./steps.ts"

/** Ends the approval for the foreground and any lease under it. The engine answers once the desktop is back. */
export const RELEASE = "control.revoke"
/** The user's approval of the foreground. It lasts until the release. */
export const GRANT = "control.grant"

/** Whether an answer to `method` can leave something the release has to take back. */
export const needsRelease = (method: string): boolean => method === GRANT || isInput(method)

const ENGINE_GONE =
  "Computer use ended while it may have been using your desktop. The app in front, the desktop space and pressed keys may not have been put back."
const NOT_GIVEN_BACK =
  "Computer use could not put your desktop back. Check which app is in front, the desktop space and pressed keys."

function isBackground(report: unknown): boolean {
  return isFields(report) && typeof report.route === "string" && report.route !== "foreground_hid"
}

/** What the answer says was left behind: a desktop that did not come back, a key or button that is still down. */
function leftBy(method: string, reply: Reply): { readonly desktop: boolean; readonly key: boolean } {
  if (method === RELEASE) {
    const key = reply.kind === "refusal" && reply.data.code === "InputFailed"
    return { desktop: reply.kind === "refusal" && !key, key }
  }
  const said = reply.kind === "refusal" ? reply.data : reply.result
  if (!isFields(said)) return { desktop: false, key: false }
  return {
    desktop: said.focusRestoration === "failed" || said.spaceRestoration === "failed",
    key: said.inputStillDown === true,
  }
}

/**
 * Whether the engine may be using the user's foreground, judged from its answers, and the word to the user when it did
 * not come back. An input counts until a report names the background or the desktop was released.
 */
export class DesktopHold {
  #mayHold = false
  #isApproved = false
  /** The engine repeats a key that stays down in every answer until it is up. The user hears of it once. */
  #isKeyDown = false
  readonly #onLeft: (message: string) => void

  constructor(onLeft: (message: string) => void) {
    this.#onLeft = onLeft
  }

  /** An approval that no input has used yet has to end with the work too. */
  get isOwedRelease(): boolean {
    return this.#mayHold || this.#isApproved
  }

  replied(method: string, reply: Reply): void {
    if (method === RELEASE || method === GRANT) this.#isApproved = method === GRANT && reply.kind !== "refusal"
    if (method !== RELEASE && !isInput(method)) return
    this.#mayHold = method !== RELEASE && (this.#mayHold || reply.kind === "refusal" || !isBackground(reply.result))
    const left = leftBy(method, reply)
    if (left.desktop || (left.key && !this.#isKeyDown)) this.#onLeft(NOT_GIVEN_BACK)
    this.#isKeyDown = left.key
  }

  /** An engine that ended by itself gave everything back first. One that was killed or crashed did not. */
  exited({ isClean }: EngineExit, running: string | undefined): void {
    const left = !isClean && (this.#mayHold || (running !== undefined && isInput(running)))
    this.#mayHold = false
    if (left) this.#onLeft(ENGINE_GONE)
  }
}
