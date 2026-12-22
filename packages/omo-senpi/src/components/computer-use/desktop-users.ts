import type { ComputerEvalBindingScope } from "./eval-binding-scope"

/** The host's signals of the cell a call came from. */
export type CellLifetimes = ComputerEvalBindingScope["lifecycle"]

/**
 * The reasons after which the work goes on. Senpi's turn is one step of the model, and a piece of work takes many; its
 * end is the end of the run, which the host reports as an event. A cell that failed or timed out ends the work.
 */
const GOES_ON: ReadonlySet<unknown> = new Set(["cell_end", "turn_end"])

/**
 * The kernels whose calls may have used the foreground, each until its cell is cut short, it is reset or its session
 * ends. The desktop goes back when the last of them ends, so the end of one kernel takes nothing from another.
 */
export class DesktopUsers {
  readonly #listening = new Map<AbortSignal, AbortController>()
  readonly #release: () => void

  constructor(release: () => void) {
    this.#release = release
  }

  /** A call of this cell may have the foreground now. Its signals may have ended during the call. */
  add({ cell, turn, kernel, session }: CellLifetimes): void {
    this.#listening.get(kernel)?.abort()
    const listening = new AbortController()
    this.#listening.set(kernel, listening)
    for (const signal of [cell, turn, kernel, session]) {
      const ended = () => {
        if (!GOES_ON.has(signal.reason)) this.#end(kernel, listening)
      }
      if (signal.aborted) ended()
      else signal.addEventListener("abort", ended, { once: true, signal: listening.signal })
    }
  }

  #end(kernel: AbortSignal, listening: AbortController): void {
    if (this.#listening.get(kernel) !== listening) return
    listening.abort()
    this.#listening.delete(kernel)
    if (this.#listening.size === 0) this.#release()
  }

  /** The whole piece of work is over, whoever took part in it. */
  clear(): void {
    for (const listening of this.#listening.values()) listening.abort()
    this.#listening.clear()
  }
}
