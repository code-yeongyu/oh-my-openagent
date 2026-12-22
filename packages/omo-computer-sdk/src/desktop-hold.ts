import { isFields } from "@oh-my-opencode/omo-computer-protocol"

import type { EngineExit } from "./child-process.ts"
import type { Reply } from "./replies.ts"
import { isInput } from "./steps.ts"

/** Ends the approval for the foreground and any lease under it. The engine answers once the desktop is back. */
export const RELEASE = "control.revoke"

const ENGINE_GONE =
  "Computer use ended while it may have been using your desktop. The app in front, the desktop space and pressed keys may not have been put back."
const NOT_GIVEN_BACK =
  "Computer use could not put your desktop back. Check which app is in front, the desktop space and pressed keys."

function isBackground(report: unknown): boolean {
  return isFields(report) && typeof report.route === "string" && report.route !== "foreground_hid"
}

function saysNotGivenBack(reply: Reply): boolean {
  const said = reply.kind === "refusal" ? reply.data : reply.result
  if (!isFields(said)) return false
  return said.inputStillDown === true || said.focusRestoration === "failed" || said.spaceRestoration === "failed"
}

/**
 * Whether the engine may be using the user's foreground, judged from its answers, and the word to the user when it did
 * not come back. An input counts until a report names the background or the desktop was released.
 */
export class DesktopHold {
  #mayHold = false
  readonly #onLeft: (message: string) => void

  constructor(onLeft: (message: string) => void) {
    this.#onLeft = onLeft
  }

  get mayHold(): boolean {
    return this.#mayHold
  }

  replied(method: string, reply: Reply): void {
    if (method === RELEASE) {
      this.#mayHold = false
      if (reply.kind === "refusal") this.#onLeft(NOT_GIVEN_BACK)
      return
    }
    if (isInput(method)) this.#mayHold ||= reply.kind === "refusal" || !isBackground(reply.result)
    if (saysNotGivenBack(reply)) this.#onLeft(NOT_GIVEN_BACK)
  }

  /** An engine that ended by itself gave everything back first. One that was killed or crashed did not. */
  exited({ isClean }: EngineExit, running: string | undefined): void {
    const left = !isClean && (this.#mayHold || (running !== undefined && isInput(running)))
    this.#mayHold = false
    if (left) this.#onLeft(ENGINE_GONE)
  }
}
