import { cancelled, NOT_SENT } from "@oh-my-opencode/omo-computer-sdk"

/**
 * Why nothing goes on without the user. The first two end with a message of theirs, the third only with `/computer on`.
 * An engine that was lost while it had the screen may have taken the user's stop with it.
 */
export type Stop = "user_stopped" | "engine_lost" | "stop_key"
/** Why the user's answer is a no: they said it, or gave no answer, or they stopped the agent. */
export type Refusal = "declined" | Stop
export type Answer = "approved" | Refusal

interface Asked {
  readonly answer: Promise<Answer>
  /** Takes the question off the screen. */
  readonly withdraw: AbortController
  waiting: number
}

/** A question whose answer counts for the current run. Calls that come together share it. */
export class RunQuestion {
  readonly #ask: (signal: AbortSignal) => Promise<boolean>
  #asked: Asked | undefined
  #answer: Exclude<Answer, Stop> | undefined
  /** They outlive the run: nothing asks before the user ends each of them. */
  readonly #stops = new Set<Stop>()

  constructor(ask: (signal: AbortSignal) => Promise<boolean>) {
    this.#ask = ask
  }

  get isApproved(): boolean {
    return this.#answer === "approved"
  }

  /** The question is on the screen now. */
  get isOpen(): boolean {
    return this.#asked !== undefined
  }

  /** Why nothing may be asked before the user acts, whatever run it is. */
  get stopped(): Stop | undefined {
    if (this.#stops.has("stop_key")) return "stop_key"
    if (this.#stops.has("user_stopped")) return "user_stopped"
    return this.#stops.has("engine_lost") ? "engine_lost" : undefined
  }

  /** The answer of this run, asked for when there is none. A caller that gives up rejects as cancelled. */
  async answer(caller: AbortSignal): Promise<Answer> {
    if (caller.aborted) throw cancelled(caller, NOT_SENT)
    const known = this.stopped ?? this.#answer
    if (known !== undefined) return known
    const asked = (this.#asked ??= this.#begin())
    const gaveUp = Promise.withResolvers<never>()
    const onAbort = () => gaveUp.reject(cancelled(caller, NOT_SENT))
    caller.addEventListener("abort", onAbort, { once: true })
    asked.waiting += 1
    try {
      return await Promise.race([asked.answer, gaveUp.promise])
    } finally {
      caller.removeEventListener("abort", onAbort)
      asked.waiting -= 1
      if (asked.waiting === 0 && this.#asked === asked) this.end()
    }
  }

  #begin(): Asked {
    const withdraw = new AbortController()
    const answer = this.#ask(withdraw.signal).then((isYes): Answer => {
      // An answer to a question that is no longer asked approves nothing.
      if (this.#asked !== asked) return this.stopped ?? "declined"
      this.#asked = undefined
      return (this.#answer = isYes ? "approved" : "declined")
    })
    // It can fail after everybody who waited has given up.
    answer.catch(() => undefined)
    const asked: Asked = { answer, withdraw, waiting: 0 }
    return asked
  }

  /** The run is over, or what was asked has changed: the answer is gone and an open question is withdrawn. */
  end(): void {
    this.#answer = undefined
    this.#asked?.withdraw.abort()
    this.#asked = undefined
  }

  stop(why: Stop): void {
    this.#stops.add(why)
    this.end()
  }

  /** The user took the stop key back. What it ended stays ended, and so does what they stopped otherwise. */
  liftStop(): void {
    this.#stops.delete("stop_key")
  }

  /** The user wrote: what they refused may be asked again. What they approved stays, and so does the stop key. */
  reopen(): void {
    this.#stops.delete("user_stopped")
    this.#stops.delete("engine_lost")
    if (!this.isApproved) this.#answer = undefined
  }
}
