import type { NativeCaptureState } from "./omo-native-summary-wiring"

export type RegistrationGate = {
  readonly isConsented: () => boolean
  readonly isSendAllowed: () => boolean
  onCaptureReady?: () => void
}

export interface RegistrationGates {
  adopt(key: symbol, gate: RegistrationGate): void
  retire(key: symbol): void
}

/**
 * Every registration of one loaded extension shares one capture state, and the newest live registration answers for
 * it. A gate closes over its registration, so it leaves with that registration's session: the shared state outlives
 * every session and would otherwise keep a retired one alive. With no registration live the state is unset again, as
 * before the first one, so nothing leaves the fan-in.
 */
export function createRegistrationGates(state: NativeCaptureState): RegistrationGates {
  const live = new Map<symbol, RegistrationGate>()
  const installNewest = (): void => {
    const newest = [...live.values()].at(-1)
    state.isConsented = newest?.isConsented
    state.isSendAllowed = newest?.isSendAllowed
    state.onCaptureReady = newest?.onCaptureReady
  }
  return {
    adopt(key, gate) {
      live.delete(key)
      live.set(key, gate)
      installNewest()
    },
    retire(key) {
      live.delete(key)
      installNewest()
    },
  }
}
