import type { ModelsInput, ModelsResult } from "../contracts"
import { type CatalogModel, modelsAnswer, OMO_HARNESS } from "../contracts/models"
import { threadToolFailure } from "../errors"

type ModelsContext = {
  readonly modelRegistry?: {
    getAvailable(): readonly CatalogModel[] | Promise<readonly CatalogModel[]>
    refresh(): Promise<unknown>
  }
}

export async function listModels(value: ModelsInput, ectx: unknown): Promise<ModelsResult> {
  const registry = (ectx as ModelsContext | undefined)?.modelRegistry
  return await modelsAnswer(value, async (refresh) => {
    if (registry === undefined)
      return {
        kind: "error",
        error: threadToolFailure(
          "unsupported",
          "This session's host gives its tools no model registry, so it cannot list models.",
          "Pass the provider/id the device runs to tool.thread_create() or tool.thread_set_model() in an eval cell.",
          { harness: OMO_HARNESS, reason: "models_unlisted" },
        ),
      }
    if (refresh) await registry.refresh()
    return await registry.getAvailable()
  })
}
