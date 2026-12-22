import type { AppHandle, AppsGetParams } from "@oh-my-opencode/omo-computer-protocol"

import { StaleHandleError } from "./errors.ts"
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

  wire(params: Pick<AppsGetParams, "name" | "window">, callId: string): AppsGetParams {
    return { ...params, callId, runGeneration: this.#turn }
  }

  returned({ id, window }: AppHandle): void {
    this.#held.set(id, window.id)
  }

  /** The window `target` stands for: a handle's own, or the one it names. */
  windowOf(target: string): string {
    return this.#held.get(target) ?? target
  }

  assertUsable(target: string): void {
    if (target.startsWith(HANDLE) && !this.#held.has(target)) throw new StaleHandleError(target)
  }
}

export function appState(handle: AppHandle): AppState {
  return { ...handle, tips: appTips(handle.window) }
}
