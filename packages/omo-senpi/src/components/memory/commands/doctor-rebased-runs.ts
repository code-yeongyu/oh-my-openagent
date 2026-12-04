import { describeRebasedIntegration, listRebasedIntegrations } from "@oh-my-opencode/memory-core/rebased-integrations"

import type { DoctorCheck } from "./doctor-checks"

export async function checkRebasedIntegrations(repoDir: string): Promise<DoctorCheck> {
  const rebased = await listRebasedIntegrations(repoDir)
  if (rebased.length === 0) {
    return { name: "rebased-runs", level: "ok", detail: "no memory run was re-applied on a replaced history" }
  }
  return {
    name: "rebased-runs",
    level: "warn",
    detail: `${rebased.map(describeRebasedIntegration).join("; ")}. Review these files; set memory.integrate_after_history_replace to false to stop re-applying runs`,
  }
}
