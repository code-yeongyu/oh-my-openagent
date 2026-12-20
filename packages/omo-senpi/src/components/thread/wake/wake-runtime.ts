import type { GatewayStore } from "../gateway/store"
import type { SameDeviceWake } from "../gateway/same-device-wake"
import type { HostEnsure } from "./host-ensure"
import {
  processHostEnsure,
  processIntakeAdmission,
  processSameDeviceWake,
  wakeSettingsReader,
  type ThreadWakeOptions,
} from "./runtime"

/**
 * The wake's sidecar entry (extensions/omo-wake.js): everything the session wake of #13037 pulls in - the carrier and
 * its host connection, the delivery consumer and its device-service client - loads only when a session first needs it,
 * so the main bundle carries nothing of it. The thread component reaches this module through `#omo-wake-runtime` and
 * keeps only lazy shells of the four calls it needs.
 */

export { startThreadWakeAtSession as startWakeAtSession } from "./runtime"

export function createSameDeviceWake(input: {
  readonly options: ThreadWakeOptions
  readonly store: GatewayStore
  readonly agentDir: () => string
  readonly sessionsDirectory: () => string
  readonly cwd: () => string
  readonly warn: (line: string) => void
}): SameDeviceWake {
  return processSameDeviceWake({
    options: input.options,
    store: input.store,
    agentDir: input.agentDir,
    sessionsDirectory: input.sessionsDirectory,
    settings: wakeSettingsReader(input.options, input.cwd, input.warn),
  })
}

export function intakeAdmission(
  options: ThreadWakeOptions,
  agentDir: () => string,
): (device: string) => Promise<"admitted" | "refused" | "unknown"> {
  return processIntakeAdmission(options, agentDir)
}

export function operatorHostEnsure(options: ThreadWakeOptions, agentDir: () => string): HostEnsure {
  return processHostEnsure(options, agentDir)
}
