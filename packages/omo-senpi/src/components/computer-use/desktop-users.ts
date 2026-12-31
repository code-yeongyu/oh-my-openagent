import type { ComputerEvalBindingScope } from "./eval-binding-scope"
import type { CallReceipt } from "./user-stop"

/** The host's signals of the cell a call came from. */
export type CellLifetimes = ComputerEvalBindingScope["lifecycle"]

/**
 * The reasons after which the work goes on. Senpi's turn is one step of the model, and a piece of work takes many; its
 * end is the end of the run, which the host reports as an event. A cell that failed or timed out ends the work.
 */
const GOES_ON: ReadonlySet<unknown> = new Set(["cell_end", "turn_end"])

/** Whether the call may have left a lease behind: it says so, or it failed and cannot rule it out. */
export function mayUseForeground(receipt: CallReceipt): boolean {
  if ("failure" in receipt) return true
  // A picture is a read, and carries no reports.
  return "reports" in receipt && receipt.reports.some(({ route }) => route === "foreground_hid")
}

interface Use {
  /** Ends the listeners on the signals of the kernel's latest cell. */
  listening: AbortController
  running: number
  foreground: boolean
}

/**
 * The kernels whose calls may be using the foreground, each until its cell is cut short, it is reset or its session
 * ends. The desktop goes back when the last of them ends, so the end of one kernel takes nothing from another, nor from
 * a call of another that still runs.
 */
export class DesktopUsers {
  readonly #uses = new Map<AbortSignal, Use>()
  /** A kernel that may have used the foreground has ended, and the desktop has not gone back since. */
  #isOwed = false
  readonly #release: () => void

  constructor(release: () => void) {
    this.#release = release
  }

  /** A call of this cell starts. The answer is called once at its end, with whether it may have the foreground. */
  begin({ cell, turn, kernel, session }: CellLifetimes): (usedForeground: boolean) => void {
    const use = this.#uses.get(kernel) ?? { listening: new AbortController(), running: 0, foreground: false }
    use.listening.abort()
    const listening = new AbortController()
    use.listening = listening
    use.running += 1
    this.#uses.set(kernel, use)
    for (const signal of [cell, turn, kernel, session]) {
      const ended = () => {
        if (!GOES_ON.has(signal.reason)) this.#end(kernel, use)
      }
      if (signal.aborted) ended()
      else signal.addEventListener("abort", ended, { once: true, signal: listening.signal })
    }
    return (usedForeground) => {
      use.running -= 1
      use.foreground ||= usedForeground
      if (use.running === 0 && !use.foreground) this.#end(kernel, use)
    }
  }

  #end(kernel: AbortSignal, use: Use): void {
    if (this.#uses.get(kernel) !== use) return
    use.listening.abort()
    this.#uses.delete(kernel)
    this.#isOwed ||= use.foreground || use.running > 0
    if (this.#uses.size === 0 && this.#isOwed) this.#release()
  }

  /** The desktop goes back now, whoever took part in the work. */
  clear(): void {
    for (const { listening } of this.#uses.values()) listening.abort()
    this.#uses.clear()
    this.#isOwed = false
  }
}
