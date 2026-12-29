import type { AppHandle, AppsGetParams } from "@oh-my-opencode/omo-computer-protocol"

import { codeOf, EngineTransportError, StaleHandleError } from "./errors.ts"
import type { ComputerEngine } from "./session.ts"
import { appTips } from "./tips.ts"

/** What getApp gives the caller: the engine's handle and advice about this app. */
export type AppState = AppHandle & { readonly tips: readonly string[] }

const HANDLE = "app:"

/** The app handles the caller holds in this turn. The engine knows more: also what never reached the caller. */
export class TurnHandles {
  readonly #held = new Map<string, string>()
  #turn = 1

  /** The next getApp tells the engine about the new turn; until then this side refuses the old handles. */
  end(): void {
    this.#held.clear()
    this.#turn += 1
  }

  call({ name }: Pick<AppsGetParams, "name">): AppCall {
    return { callId: crypto.randomUUID(), name, turn: this.#turn }
  }

  /** A handle of a turn that ended while the call ran reaches nobody. */
  assertCurrent({ id }: AppHandle, { turn }: AppCall): void {
    if (turn !== this.#turn) throw new StaleHandleError(id)
  }

  returned({ id, window }: AppHandle): void {
    this.#held.set(id, window.id)
  }

  /** The window `target` stands for: a handle's own, or the one it names. Null for a handle that is not held. */
  windowOf(target: string): string | null {
    return target.startsWith(HANDLE) ? (this.#held.get(target) ?? null) : target
  }

  assertUsable(target: string): void {
    if (target.startsWith(HANDLE) && !this.#held.has(target)) throw new StaleHandleError(target)
  }
}

/** An `apps.get` this side sent, by the name it asked for and the turn it was sent in. */
export interface AppCall {
  readonly callId: string
  readonly name: string
  readonly turn: number
}

/** An app the engine did not take back. Its window stays reserved until the reservation runs out. */
interface Unreleased {
  readonly app: string
  readonly code: unknown
  readonly message: string
}

/**
 * Nobody received these apps: the engine drops their handles and frees their windows. It may refuse, but the call has
 * its answer by then and may have sent input, so a refusal is reported beside the answer and never thrown.
 */
export async function giveBack(
  engine: ComputerEngine,
  calls: readonly AppCall[],
): Promise<{ readonly unreleased?: readonly Unreleased[] }> {
  const unreleased: Unreleased[] = []
  for (const { callId, name } of calls) {
    try {
      await engine.request({ method: "apps.release", params: { callId } })
    } catch (error) {
      // An engine that is gone holds nothing.
      if (error instanceof EngineTransportError) continue
      unreleased.push({
        app: name,
        code: codeOf(error),
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return unreleased.length === 0 ? {} : { unreleased }
}

export function appState(handle: AppHandle): AppState {
  return { ...handle, tips: appTips(handle.window) }
}
