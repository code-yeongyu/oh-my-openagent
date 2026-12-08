import { isAbsolute, normalize } from "node:path"
import { createDeviceConnection } from "../../remote/device-connection"
import type { RemoteFailure } from "../../remote/types"
import { createOmoNativeProductConfig } from "../../telemetry/product-identity"
import type { OmoFailure } from "../contract"
import type { MemberOf } from "../root/members"
import { stoppedBy, waitSignal } from "../root/wait-signal"
import { noDeviceServiceHome } from "."
import type { DeviceListing } from "../devices/types"

const pathKey = (path: string): string => {
  const normalized = normalize(path).replace(/[/\\]+$/, "")
  return process.platform === "darwin" || process.platform === "win32" ? normalized.toLowerCase() : normalized
}

// The service's message may contain private paths or other data. Only its code crosses the SDK boundary.
const unavailable = (failure: RemoteFailure): OmoFailure => ({
  kind: "error",
  error: {
    code: "device_service_unavailable",
    message: "The device service did not confirm the endpoint operation.",
    next_action: "Call deviceService.status, then retry.",
    details: {
      code: failure.code,
      ...(typeof failure.details?.["local_api_code"] === "string"
        ? { local_api_code: failure.details["local_api_code"] }
        : {}),
    },
  },
})

export function endpointMembers(options: {
  readonly stateDir: () => string | undefined
  readonly agentDir: () => string
  readonly timers?: DeviceListing["timers"]
}): {
  readonly endpoints: MemberOf<"deviceService.endpoints">
  readonly unregisterEndpoint: MemberOf<"deviceService.unregisterEndpoint">
} {
  const open = () => {
    const stateDir = options.stateDir()
    return stateDir === undefined
      ? undefined
      : createDeviceConnection({
          version: createOmoNativeProductConfig().packageVersion,
          stateDir,
          ...(options.timers === undefined ? {} : { timers: options.timers }),
        })
  }
  return {
    endpoints: async (_input, callOptions = {}) => {
      const signal = waitSignal(callOptions, options.timers)
      if (signal?.aborted) return stoppedBy(signal)
      const connection = open()
      if (connection === undefined) return noDeviceServiceHome()
      try {
        const answer = await connection.member(
          signal === undefined ? undefined : { signal },
          10_000,
          false,
          async (service) => ({ kind: "ok", value: await service.endpoints() }),
        )
        if (signal?.aborted) return stoppedBy(signal)
        return answer.kind === "error" ? unavailable(answer) : answer
      } finally {
        connection.close()
      }
    },
    unregisterEndpoint: async ({ agentDir, force = false }, callOptions = {}) => {
      if (!isAbsolute(agentDir))
        return {
          kind: "error",
          error: {
            code: "invalid_arguments",
            message: "agentDir must be an absolute registered directory.",
            next_action: "Call deviceService.endpoints and pass a listed directory.",
          },
        }
      const signal = waitSignal(callOptions, options.timers)
      if (signal?.aborted) return stoppedBy(signal)
      const connection = open()
      if (connection === undefined) return noDeviceServiceHome()
      try {
        const listed = await connection.member(
          signal === undefined ? undefined : { signal },
          10_000,
          false,
          async (service) => ({ kind: "ok", value: await service.endpoints() }),
        )
        if (signal?.aborted) return stoppedBy(signal)
        if (listed.kind === "error") return unavailable(listed)
        const registered = listed.value.find((dir) => pathKey(dir) === pathKey(agentDir))
        if (registered === undefined)
          return {
            kind: "error",
            error: {
              code: "not_found",
              message: "The directory is not registered with this device service.",
              next_action: "Call deviceService.endpoints and pass a listed directory.",
            },
          }
        if (!force && pathKey(registered) === pathKey(options.agentDir()))
          return {
            kind: "error",
            error: {
              code: "invalid_arguments",
              message: "Withdrawing the current agent directory needs force.",
              next_action: "Pass force only to withdraw this agent directory intentionally.",
              details: { reason: "own_agent_dir" },
            },
          }
        // Before sending, cancellation changes nothing. After sending, wait for the service's acknowledgement.
        if (signal?.aborted) return stoppedBy(signal)
        const withdrawn = await connection.member(undefined, 10_000, true, async (service) => {
          await service.unregisterEndpoints(registered)
          return { kind: "ok", value: { unregistered: true as const, agentDir: registered } }
        })
        return withdrawn.kind === "error" ? unavailable(withdrawn) : withdrawn
      } finally {
        connection.close()
      }
    },
  }
}
