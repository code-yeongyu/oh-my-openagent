import type { EngineModelListing, EnginePort } from "../../../packages/omo-senpi/src/components/omo-sdk/engine/port"
import type { Recorder } from "./recorder"

// The engine's exported models.list (the engine port as far as threads.models reaches it): one call, answered with the
// scenario's stated listing, else no models.
export function enginePort(recorder: Recorder): EnginePort {
  return {
    models: {
      list: async (input) => {
        const { result } = recorder.record("engine", "models.list", { ...input })
        return (result as EngineModelListing | undefined) ?? { kind: "ok", value: { models: [] } }
      },
    },
  }
}

// The engine's model catalog as slice C1b's diagnostics.models reads it (diagnostics-contract EngineModelsPort, #15022):
// one engine.models.list call, answered with the scenario's stated models, else none.
export function engineModelsPort(recorder: Recorder) {
  return {
    modelsList: async () => {
      const { result } = recorder.record("engine", "models.list")
      return Array.isArray(result) ? (result as readonly { readonly provider: string; readonly id: string }[]) : []
    },
  }
}
