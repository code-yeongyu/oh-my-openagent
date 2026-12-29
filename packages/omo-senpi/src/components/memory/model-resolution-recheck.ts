import { recheckAfterCatalogRefresh, refreshableModelCatalog } from "@oh-my-opencode/senpi-task"

import type { ReflectionModelResolution } from "./worker/resolve-model"

/**
 * A reflection or facts category whose models the live registry does not list is confirmed against one catalog
 * refresh before the run gives up on it or rides a model beyond the category (#16732). A resolution with a
 * `source` is such a ride: the category itself resolved nothing. A model still absent keeps its first answer.
 */
export function resolveMemoryModelAfterRefresh(input: {
  readonly resolve: () => ReflectionModelResolution
  readonly registry: unknown
  readonly env?: NodeJS.ProcessEnv
  readonly warn?: (message: string, details?: unknown) => void
}): Promise<ReflectionModelResolution> {
  return recheckAfterCatalogRefresh({
    check: input.resolve,
    missed: (resolution) =>
      resolution.kind === "category_unavailable"
        ? resolution.cause === "model_unavailable"
        : resolution.source !== undefined,
    catalog: refreshableModelCatalog(input.registry),
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.warn === undefined ? {} : { warn: input.warn }),
  })
}
