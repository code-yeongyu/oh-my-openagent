import { threadToolFailure } from "../errors"
import type { ModelsInput } from "./param-types"
import type { ModelsResult, ThreadDataError } from "./results"

export const OMO_HARNESS = "omo"

export type CatalogModel = { readonly provider: string; readonly id: string; readonly name?: string }

/** Where a `models` answer reads the models a session can switch to; a source that cannot list them refuses. */
export type AvailableModels = (refresh: boolean) => Promise<readonly CatalogModel[] | ThreadDataError>

/**
 * FAP `models` for the omo harness, the one answer the tool and the SDK give: the models a session can switch to, as
 * `provider/id`. The source is the set the engine's `set_model` checks (`ModelRegistry.getAvailable()`), so
 * thread_set_model takes every id listed, and it is a subset of what `open_session` resolves thread_create's `model` against.
 */
export async function modelsAnswer(value: ModelsInput, available: AvailableModels): Promise<ModelsResult> {
  if (value.harness !== OMO_HARNESS)
    return {
      kind: "error",
      error: threadToolFailure(
        "invalid_arguments",
        `No harness "${value.harness}": one of ${OMO_HARNESS}.`,
        `Pass harness "${OMO_HARNESS}".`,
        { harnesses: [OMO_HARNESS] },
      ),
    }
  const listed = await available(value.refresh === true)
  if ("kind" in listed) return listed
  const models = listed.map((model) => ({
    id: `${model.provider}/${model.id}`,
    ...(model.name === undefined || model.name === model.id ? {} : { label: model.name }),
  }))
  return { kind: "ok", harness: OMO_HARNESS, models }
}
