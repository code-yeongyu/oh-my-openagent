import { RunnerError } from "./in-process/runner-error"

// Kept apart from provider-request-gate: the CLI spawn builder is on the cold member extension's readiness path, which
// must not load the gate's config, utils and senpi-barrel graph.

/** `task.allowedProviders` is set, but the launch would not record the child's spawn ancestry its gate keys on. */
class DelegationRefusedAncestryUnrecorded extends Error {
  constructor(detail: string) {
    super(
      `task.allowedProviders is set in omo.json, but ${detail}, so the child's provider gate could not tell it is a ` +
        "delegated task. The child is not started; upgrade senpi or remove task.allowedProviders.",
    )
    this.name = "DelegationRefusedAncestryUnrecorded"
  }
}

/** A launch with `task.allowedProviders` set that would drop the child's spawn ancestry; `detail` names why. */
export function ancestryUnrecordedRefusal(detail: string): RunnerError {
  const refusal = new DelegationRefusedAncestryUnrecorded(detail)
  return new RunnerError({ kind: "model_unavailable", message: refusal.message, cause: refusal })
}

/** `task.allowedProviders` is set, but the engine the child would run on sends a request a handler refuses (omo#16617). */
class DelegationRefusedEngineCannotEnforce extends Error {
  constructor(detail: string) {
    super(
      `task.allowedProviders is set in omo.json, but ${detail}, so the delegated child could reach a provider outside the ` +
        "list. The child is not started; upgrade that senpi or remove task.allowedProviders.",
    )
    this.name = "DelegationRefusedEngineCannotEnforce"
  }
}

/** A launch with `task.allowedProviders` set onto an engine older than senpi#8465; `detail` names that engine. */
export function engineCannotEnforceRefusal(detail: string): RunnerError {
  const refusal = new DelegationRefusedEngineCannotEnforce(detail)
  return new RunnerError({ kind: "model_unavailable", message: refusal.message, cause: refusal })
}
