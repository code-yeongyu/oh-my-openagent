import { randomUUID } from "node:crypto"
import type { ChildEngine } from "@oh-my-opencode/omo-computer-sdk"

import type { UserQuestion } from "./confirm-question"
import { quotedName } from "./foreign-name"
import { ComputerNotAllowed } from "./run-approvals"
import { RunQuestion, type Stop } from "./run-question"
import { type CallReceipt, screenStopOf } from "./user-stop"

type Engine = Pick<ChildEngine, "appInFront" | "exited" | "grantForeground">

/** What the user reads. An approval covers the screen and not one app, so the app in front is named as what it is. */
function question(name: string | undefined): UserQuestion {
  const app = quotedName(name)
  return {
    title:
      app === undefined ? "Let the agent take over your screen?" : `Let the agent take over your screen and ${app}?`,
    body: [
      // Our words come first: a line takes its direction from its first letter.
      app === undefined ? "No app is in front right now." : `In front right now: ${app}.`,
      "The agent takes the screen, the pointer and the keyboard, and may switch to other apps.",
      "This holds until this task ends. Press Escape, a key or a mouse button to take your screen back.",
    ].join(" "),
  }
}

/**
 * The user's approval of the foreground. It has its own question: neither full access nor the permission for input is
 * one. The engine holds it from the yes to the next release, and every end of it here goes with a release there.
 */
export class ForegroundApproval {
  readonly #question: RunQuestion
  /** The engine that is asked for or has the approval. Another one knows nothing of it. */
  #engine: Engine | undefined
  #granting: Promise<void> | undefined
  #run = new AbortController()
  readonly #onLost: () => void

  /** `onLost`: the engine was gone while it had the approval, and no call is left that could say so. */
  constructor(ask: (question: UserQuestion, signal: AbortSignal) => Promise<boolean>, onLost: () => void) {
    this.#onLost = onLost
    this.#question = new RunQuestion(async (signal) => ask(question(await this.#engine?.appInFront(signal)), signal))
  }

  /** Whether the engine has the approval, or is about to. */
  get isGiven(): boolean {
    return this.#granting !== undefined
  }

  /** Before any other question for the screen: while it is the user's until they act, none is worth asking. */
  refuseStopped(): void {
    const why = this.#question.stopped
    if (why !== undefined) throw new ComputerNotAllowed(why)
  }

  /** Resolves when the engine has the user's approval. */
  async take(engine: Engine, signal: AbortSignal): Promise<void> {
    if (this.#engine !== engine) this.#follow(engine)
    const { signal: run } = this.#run
    const answer = await this.#question.answer(signal)
    if (answer !== "approved") throw new ComputerNotAllowed(answer)
    // When the run has ended since the yes, its signal keeps the grant from being sent.
    const granting = (this.#granting ??= engine.grantForeground(
      { reason: "The user approved it for this task", confirmationId: randomUUID() },
      run,
    ))
    try {
      await granting
    } catch (error) {
      // The user's yes still counts, so the next call may send it again.
      if (this.#granting === granting) this.#granting = undefined
      throw error
    }
  }

  /** One that is gone while it has the approval may have taken the user's stop with it, also between two calls. */
  #follow(engine: Engine): void {
    this.end()
    this.#engine = engine
    void engine.exited.then(() => {
      if (this.#engine !== engine || !this.isGiven) return
      this.stop("engine_lost")
      this.#onLost()
    })
  }

  /** The approval ends with the release that the caller asks the engine for, or with the engine it is about to end. */
  end(): void {
    this.#question.end()
    this.#run.abort(new Error("The use of the screen is over"))
    this.#run = new AbortController()
    this.#granting = undefined
  }

  get isAsking(): boolean {
    return this.#question.isOpen
  }

  /** The user took the screen back, or stopped the agent. Nothing asks before they write. */
  stop(why: Stop): void {
    this.end()
    this.#question.stop(why)
  }

  /** The answer to an approved call: some end the use of the screen. */
  see(receipt: CallReceipt): void {
    const why = screenStopOf(receipt)
    if (why !== undefined) this.stop(why)
  }

  liftStop(): void {
    this.#question.liftStop()
  }

  reopen(): void {
    this.#question.reopen()
  }
}
