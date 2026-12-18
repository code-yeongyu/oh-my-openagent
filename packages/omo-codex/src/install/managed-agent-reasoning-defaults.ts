import { CODEX_ASTRA_MODEL } from "./codex-model-catalog"

// The Astra ids the bundled agents shipped before CODEX_ASTRA_MODEL, oldest first; history keeps them literal.
const PREVIOUS_CODEX_ASTRA_MODELS = ["gpt-6-astra", "gpt-6.2-astra"] as const
const FIRST_CODEX_ASTRA_MODEL = PREVIOUS_CODEX_ASTRA_MODELS[0]

export interface PreservedAgentReasoning {
  readonly model: string | null
  readonly effort: string
}

interface ManagedReasoningUpgradeStep {
  readonly previous: PreservedAgentReasoning
  readonly current: PreservedAgentReasoning
}

// Each Astra id replaced the one before it at the same effort, so an agent's Astra history is one chain per effort.
function astraModelBumps(effort: string): ManagedReasoningUpgradeStep[] {
  const steps: ManagedReasoningUpgradeStep[] = []
  let previous: string = FIRST_CODEX_ASTRA_MODEL
  for (const model of [...PREVIOUS_CODEX_ASTRA_MODELS.slice(1), CODEX_ASTRA_MODEL]) {
    steps.push({ previous: { model: previous, effort }, current: { model, effort } })
    previous = model
  }
  return steps
}

const MANAGED_REASONING_DEFAULT_UPGRADES = new Map<string, readonly ManagedReasoningUpgradeStep[]>([
  [
    "explorer",
    [
      {
        previous: { model: "gpt-5.6-luna-fast", effort: "low" },
        current: { model: "gpt-5.6-terra", effort: "medium" },
      },
      {
        previous: { model: "gpt-5.6-terra", effort: "medium" },
        current: { model: "gpt-5.6-luna", effort: "low" },
      },
      {
        previous: { model: "gpt-5.6-luna", effort: "low" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "low" },
      },
      {
        previous: { model: FIRST_CODEX_ASTRA_MODEL, effort: "low" },
        current: { model: "gpt-6-luna", effort: "low" },
      },
    ],
  ],
  [
    "librarian",
    [
      {
        previous: { model: "gpt-5.6-luna-fast", effort: "low" },
        current: { model: "gpt-5.6-terra", effort: "medium" },
      },
      {
        previous: { model: "gpt-5.6-terra", effort: "medium" },
        current: { model: "gpt-5.6-luna", effort: "low" },
      },
      {
        previous: { model: "gpt-5.6-luna", effort: "low" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "low" },
      },
      {
        previous: { model: FIRST_CODEX_ASTRA_MODEL, effort: "low" },
        current: { model: "gpt-6-luna", effort: "low" },
      },
    ],
  ],
  [
    "metis",
    [
      {
        previous: { model: "gpt-5.6-sol", effort: "high" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "high" },
      },
      ...astraModelBumps("high"),
    ],
  ],
  [
    "lazycodex-worker-low",
    [
      {
        previous: { model: "gpt-5.6-luna", effort: "high" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "high" },
      },
      ...astraModelBumps("high"),
    ],
  ],
  [
    "momus",
    [
      {
        previous: { model: "gpt-5.5", effort: "xhigh" },
        current: { model: "gpt-5.6-sol", effort: "ultra" },
      },
      {
        previous: { model: "gpt-5.6-sol", effort: "ultra" },
        current: { model: "gpt-5.6-terra", effort: "high" },
      },
      {
        previous: { model: "gpt-5.6-terra", effort: "high" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "high" },
      },
      ...astraModelBumps("high"),
    ],
  ],
  [
    "plan",
    [
      {
        previous: { model: "gpt-5.6-sol", effort: "xhigh" },
        current: { model: "gpt-5.6-sol", effort: "max" },
      },
      {
        previous: { model: "gpt-5.6-sol", effort: "max" },
        current: { model: "gpt-5.6-sol", effort: "high" },
      },
      {
        previous: { model: "gpt-5.6-sol", effort: "high" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "high" },
      },
      ...astraModelBumps("high"),
    ],
  ],
  [
    "lazycodex-worker-medium",
    [
      {
        previous: { model: "gpt-5.6-sol", effort: "high" },
        current: { model: "gpt-5.6-luna", effort: "max" },
      },
      {
        previous: { model: "gpt-5.6-luna", effort: "max" },
        current: { model: "gpt-5.6-terra", effort: "high" },
      },
      {
        previous: { model: "gpt-5.6-terra", effort: "high" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "high" },
      },
      ...astraModelBumps("high"),
    ],
  ],
  [
    "lazycodex-worker-high",
    [
      {
        previous: { model: "gpt-5.6-sol", effort: "max" },
        current: { model: "gpt-5.6-sol", effort: "medium" },
      },
      {
        previous: { model: "gpt-5.6-sol", effort: "medium" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "medium" },
      },
      ...astraModelBumps("medium"),
    ],
  ],
  [
    "lazycodex-code-reviewer",
    [
      {
        previous: { model: "gpt-5.6-sol", effort: "xhigh" },
        current: { model: "gpt-5.6-terra", effort: "medium" },
      },
      {
        previous: { model: "gpt-5.6-terra", effort: "medium" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "medium" },
      },
      ...astraModelBumps("medium"),
    ],
  ],
  [
    "lazycodex-clone-fidelity-reviewer",
    [
      {
        previous: { model: "gpt-5.6-sol", effort: "xhigh" },
        current: { model: "gpt-5.6-terra", effort: "high" },
      },
      {
        previous: { model: "gpt-5.6-terra", effort: "high" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "high" },
      },
      ...astraModelBumps("high"),
    ],
  ],
  [
    "lazycodex-qa-executor",
    [
      {
        previous: { model: "gpt-5.6-terra", effort: "medium" },
        current: { model: "gpt-5.6-luna", effort: "high" },
      },
      {
        previous: { model: "gpt-5.6-luna", effort: "high" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "high" },
      },
      ...astraModelBumps("high"),
    ],
  ],
  [
    "lazycodex-gate-reviewer",
    [
      {
        previous: { model: "gpt-5.6-sol", effort: "xhigh" },
        current: { model: "gpt-5.6-sol", effort: "high" },
      },
      {
        previous: { model: "gpt-5.6-sol", effort: "high" },
        current: { model: "gpt-5.6-sol", effort: "low" },
      },
      {
        previous: { model: "gpt-5.6-sol", effort: "low" },
        current: { model: FIRST_CODEX_ASTRA_MODEL, effort: "low" },
      },
      ...astraModelBumps("low"),
    ],
  ],
])

export function resolveManagedAgentReasoning(input: {
  readonly agentName: string
  readonly bundledModel: string | null
  readonly bundledEffort: string | null
  readonly preserved: PreservedAgentReasoning
}): string {
  const steps = MANAGED_REASONING_DEFAULT_UPGRADES.get(input.agentName)
  if (steps === undefined) return input.preserved.effort
  const latest = steps[steps.length - 1]
  if (latest === undefined) return input.preserved.effort
  // A model-only upgrade must not invalidate cached bundles with the same current effort.
  const bundledMatchesCurrentEffort =
    input.bundledEffort === latest.current.effort &&
    steps.some((step) => input.bundledModel === step.current.model && input.bundledEffort === step.current.effort)
  if (!bundledMatchesCurrentEffort) return input.preserved.effort
  const preservedMatchesAnyStep = steps.some(
    (step) => input.preserved.model === step.previous.model && input.preserved.effort === step.previous.effort,
  )
  return preservedMatchesAnyStep ? latest.current.effort : input.preserved.effort
}
