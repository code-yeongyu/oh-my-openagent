import { createHostGenerationView } from "../runners/rpc-host/generation-view"
import type { DestructionPort } from "../steering/types"
import { createTaskLifecycle } from "./create"
import type { LifecycleDeps } from "./port"
import type { TaskLifecycle } from "./types"

export type HostTaskLifecycleCompositionInput = Omit<LifecycleDeps, "hostKeyRoot" | "hostGenerationView"> & {
  /** Agent dir where the task hosts write their launch key records and generation directories. */
  readonly agentDir?: string
}

export interface HostTaskLifecycleComposition {
  readonly lifecycle: TaskLifecycle
  readonly destruction: DestructionPort
}

/**
 * Single composition factory for host-backed task lifecycles and their manager destruction port
 * (#17468). Both the production omo-senpi engine and the real-host recovery test world assemble
 * through this helper so hostKeyRoot, hostGenerationView, parkTerminalResident and
 * hostSessionCancel never drift apart.
 */
export function composeHostTaskLifecycle(input: HostTaskLifecycleCompositionInput): HostTaskLifecycleComposition {
  const { agentDir, ...deps } = input
  const lifecycle = createTaskLifecycle({
    ...deps,
    ...(agentDir === undefined
      ? {}
      : {
          hostKeyRoot: agentDir,
          hostGenerationView: createHostGenerationView(agentDir),
        }),
  })
  const destruction: DestructionPort = {
    destroyResidentTask: (taskId, cause) => lifecycle.destroyResidentTask(taskId, cause),
    parkTerminalResident: (taskId) => lifecycle.parkTerminalResident(taskId),
    ...(lifecycle.hostSessionCancel === undefined ? {} : { hostSessionCancel: lifecycle.hostSessionCancel }),
  }
  return { lifecycle, destruction }
}
