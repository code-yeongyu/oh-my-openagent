import type { ModelsInput, ThreadToolResult } from "../contracts"
import { failure } from "./internals"

export const OMO_HARNESS = "omo"

type CatalogModel = { readonly provider: string; readonly id: string; readonly name?: string }

type ModelsContext = {
  readonly modelRegistry?: {
    getAvailable(): readonly CatalogModel[] | Promise<readonly CatalogModel[]>
    refresh(): Promise<unknown>
  }
}

/**
 * FAP `models` for the omo harness: the models senpi's registry has credentials for, as `provider/id`. This is the
 * catalog the engine's `set_model` checks (so thread_set_model takes every id listed), and a subset of what
 * `open_session` resolves thread_create's `model` against.
 */
export async function listModels(value: ModelsInput, ectx: unknown): Promise<ThreadToolResult> {
  if (value.harness !== OMO_HARNESS)
    return failure(
      "invalid_arguments",
      `No harness "${value.harness}": one of ${OMO_HARNESS}.`,
      `Pass harness "${OMO_HARNESS}".`,
      { harnesses: [OMO_HARNESS] },
    )
  const registry = (ectx as ModelsContext | undefined)?.modelRegistry
  if (registry === undefined)
    return failure(
      "unsupported",
      "This session's host gives its tools no model registry, so it cannot list models.",
      "Pass the provider/id the device runs to tool.thread_create() or tool.thread_set_model() in an eval cell.",
      { harness: OMO_HARNESS, reason: "models_unlisted" },
    )
  if (value.refresh === true) await registry.refresh()
  const models = (await registry.getAvailable()).map((model) => ({
    id: `${model.provider}/${model.id}`,
    ...(model.name === undefined || model.name === model.id ? {} : { label: model.name }),
  }))
  return { kind: "ok", harness: OMO_HARNESS, models }
}
