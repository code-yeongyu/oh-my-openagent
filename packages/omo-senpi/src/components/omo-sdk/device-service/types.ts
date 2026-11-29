// The device-service namespace's types, alone so a published type can name them without its implementation (omo-ai/sdk,
// #15641).
import type { Status } from "@oh-my-opencode/device-service-core/device-service"
import type { OmoResult } from "../result"

export type DeviceServiceStatusPort = (options: {
  readonly stateDir: string
  readonly signal?: AbortSignal
}) => Promise<Pick<Status, "state" | "device"> | "not_running" | "no_answer">

export type DeviceServiceStatus = {
  /**
   * `not_running` when no device service listens on this machine, `no_answer` when one is there but did not answer in
   * time (unknown, not offline); otherwise the service's own state.
   */
  readonly state: Status["state"] | "not_running" | "no_answer"
  readonly connected: boolean
  readonly device: { readonly id: string; readonly name: string } | null
}

export type DeviceServiceApi = {
  /** `signal` stops the wait: the answer is then `no_answer`. */
  readonly status: (options?: { readonly signal?: AbortSignal }) => Promise<OmoResult<DeviceServiceStatus>>
}
