import { LocalApiError, readBackgroundSetup, readDeviceServiceStatus } from "@oh-my-opencode/device-service-core"
import { createOmoNativeProductConfig } from "../../telemetry/product-identity"
import { ok, type OmoResult, refused } from "../result"
import type { DeviceServiceApi, DeviceServiceStatus, DeviceServiceStatusPort } from "./types"

export type { DeviceServiceApi, DeviceServiceStatus, DeviceServiceStatusPort }

const readStatus: DeviceServiceStatusPort = ({ stateDir, signal }) =>
  readDeviceServiceStatus({
    stateDir,
    version: createOmoNativeProductConfig().packageVersion,
    ...(signal === undefined ? {} : { signal }),
  })

/**
 * The answer for a root whose environment names no device-service state dir and no home: it has no device service of its
 * own, and the process's home belongs to someone else's sign-in (a sandboxed test or script must never reach it).
 */
export const noDeviceServiceHome = (): OmoResult<never> =>
  refused(
    "device_service_unavailable",
    "this SDK's environment names no home and no device-service state dir, so it has no device service to reach",
    "pass home, or set HOME (USERPROFILE on Windows) or OMO_DEVICE_SERVICE_STATE_DIR in the env you give createOmoSdk",
    { code: "no_home" },
  )

export function createDeviceServiceApi(options: {
  readonly stateDir: () => string | undefined
  readonly status?: DeviceServiceStatusPort
}): Pick<DeviceServiceApi, "status"> {
  const status = options.status ?? readStatus
  return {
    async status(callOptions = {}) {
      const stateDir = options.stateDir()
      if (stateDir === undefined) return noDeviceServiceHome()
      try {
        const answer = await status({
          stateDir,
          ...(callOptions.signal === undefined ? {} : { signal: callOptions.signal }),
        })
        if (answer === "not_running") {
          const setup = readBackgroundSetup(stateDir)
          if (setup?.state === "setup_failed") return ok({ state: setup.state, connected: false, device: null, setup })
        }
        if (answer === "not_running" || answer === "no_answer")
          return ok({ state: answer, connected: false, device: null })
        return ok({
          state: answer.state,
          connected: answer.state === "connected",
          device: answer.device === null ? null : { id: answer.device.id, name: answer.device.name },
        })
      } catch (error) {
        return refused(
          "device_service_unavailable",
          "this machine's device service did not prove itself",
          "restart the device service, then retry",
          { code: error instanceof LocalApiError ? error.code : "unknown" },
        )
      }
    },
  }
}
