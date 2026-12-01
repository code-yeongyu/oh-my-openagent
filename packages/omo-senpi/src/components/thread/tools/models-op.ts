import type { ModelsInput, ModelsResult } from "../contracts"
import { threadToolFailure } from "../errors"

type CatalogModel = { readonly provider: string; readonly id: string; readonly name?: string }

type ModelsContext = {
  readonly modelRegistry?: {
    getAvailable(): readonly CatalogModel[] | Promise<readonly CatalogModel[]>
    refresh(): Promise<unknown>
  }
}

/**
 * The models a session can switch to, as `provider/id`. The source is the set the engine's `set_model` checks
 * (`ModelRegistry.getAvailable()`), so thread_set_model takes every id listed, and it is a subset of what `open_session`
 * resolves thread_create's `model` against.
 */
export async function listModels(value: ModelsInput, ectx: unknown): Promise<ModelsResult> {
  const registry = (ectx as ModelsContext | undefined)?.modelRegistry
  if (registry === undefined)
    return {
      kind: "error",
      error: threadToolFailure(
        "unsupported",
        "This session's host gives its tools no model registry, so it cannot list models.",
        "Pass the provider/id the device runs to tool.thread_create() or tool.thread_set_model() in an eval cell.",
        { reason: "models_unlisted" },
      ),
    }
  if (value.refresh === true) await registry.refresh()
  const models = (await registry.getAvailable()).map((model) => ({
    id: `${model.provider}/${model.id}`,
    ...(model.name === undefined || model.name === model.id ? {} : { label: model.name }),
  }))
  return { kind: "ok", models }
}
