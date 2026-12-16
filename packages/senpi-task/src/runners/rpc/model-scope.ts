import { applyChildModelScope } from "../../child-model-scope"
import type { RpcRunnerSpec } from "../types"
import type { RpcProtocolClient } from "./protocol-client"

/**
 * A per-child process takes its task.allowedProviders scope over its own RPC pipe, after a resumed session is switched
 * in (so the scope belongs to the session the child runs) and before its first input.
 */
export async function applyProcessModelScope(
  client: Pick<RpcProtocolClient, "send">,
  spec: RpcRunnerSpec,
): Promise<void> {
  if (spec.scopedModels === undefined) return
  await applyChildModelScope(spec.task_id, spec.scopedModels, {
    set: async (models) => {
      const response = await client.send({ type: "set_scoped_models", models })
      if (!response.success) throw new Error(`refused: ${response.error}`)
    },
    read: async () => {
      const response = await client.send({ type: "get_state" })
      return response.success && response.command === "get_state" ? response.data.scopedModels : undefined
    },
  })
}
