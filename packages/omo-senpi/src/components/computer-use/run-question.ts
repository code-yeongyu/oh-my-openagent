import { cancelled, NOT_SENT } from "@oh-my-opencode/omo-computer-sdk"

/** How the user stopped the agent. Only the first ends with a message of theirs; the engine keeps the stop key. */
export type Stop = "user_stopped" | "stop_key"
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
  /** Outlives the run: nothing asks before the user writes. */
  #stop: Stop | undefined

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

  /** The answer of this run, asked for when there is none. A caller that gives up rejects as cancelled. */
  async answer(caller: AbortSignal): Promise<Answer> {
    if (caller.aborted) throw cancelled(caller, NOT_SENT)
    const known = this.#stop ?? this.#answer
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
      if (this.#asked !== asked) return this.#stop ?? "declined"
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
    this.#stop = why
    this.end()
  }

  /** The user wrote: what they refused may be asked again. What they approved stays. */
  reopen(): void {
    this.#stop = undefined
    if (!this.isApproved) this.#answer = undefined
  }
}
