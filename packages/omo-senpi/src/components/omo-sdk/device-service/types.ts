// The device-service namespace's types, alone so a published type can name them without its implementation (omo-ai/sdk,
// #15641).
import type { BackgroundSetup, Status } from "@oh-my-opencode/device-service-core/device-service"
import type { OmoResult } from "../result"
import type { OmoValue } from "../contract/failure"

export type DeviceServiceStatusPort = (options: {
  readonly stateDir: string
  readonly signal?: AbortSignal
}) => Promise<Pick<Status, "state" | "device"> | "not_running" | "no_answer">

export type DeviceServiceStatus = {
  /**
   * `not_running` when no device service listens on this machine, `no_answer` when one is there but did not answer in
   * time (unknown, not offline); `setup_failed` when none listens because the setup `omo login` started in the
   * background failed (omo#15672), with `setup` saying why and what to run; otherwise the service's own state.
   */
  readonly state: Status["state"] | "not_running" | "no_answer" | "setup_failed"
  readonly connected: boolean
  readonly device: { readonly id: string; readonly name: string } | null
  readonly setup?: Extract<BackgroundSetup, { readonly state: "setup_failed" }>
}

export type DeviceServiceApi = {
  /** `signal` stops the wait: the answer is then `no_answer`. */
  readonly status: (options?: { readonly signal?: AbortSignal }) => Promise<OmoResult<DeviceServiceStatus>>
  readonly endpoints: (
    input?: Readonly<Record<string, never>>,
    options?: { readonly signal?: AbortSignal; readonly deadline_ms?: number },
  ) => Promise<OmoValue<readonly string[]>>
  readonly unregisterEndpoint: (
    input: { readonly agentDir: string; readonly force?: boolean },
    options?: { readonly signal?: AbortSignal; readonly deadline_ms?: number },
  ) => Promise<OmoValue<{ readonly unregistered: true; readonly agentDir: string }>>
}
