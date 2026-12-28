import { loadSenpiBarrel } from "../lazy/senpi-barrel"
import { recheckAfterCatalogRefresh, type RefreshableModelCatalog } from "../senpi/catalog-refresh"
import type { ChildPlanner, ManagerStartSpec, PlanResolution } from "./types"

// An explicit pin resolves through senpi's resolver, read synchronously from the lazy barrel (#9722),
// so a cold process's first spawn must load it before planning. A plan refused as model_unavailable
// is confirmed against one catalog refresh before the refusal stands (#16731).
export async function planWithWarmBarrel(
  planner: ChildPlanner,
  spec: ManagerStartSpec,
  modelCatalog?: () => RefreshableModelCatalog | undefined,
): Promise<PlanResolution> {
  await loadSenpiBarrel()
  return recheckAfterCatalogRefresh({
    check: () => planner(spec),
    missed: (resolution) => resolution.kind === "error" && resolution.error.code === "model_unavailable",
    catalog: modelCatalog?.(),
  })
}
