import { loadOmoConfig, type OmoConfigDiagnostic, resolveModelReferences } from "@oh-my-opencode/omo-config-core"
import { describeModelChains, type ModelChainEntry } from "@oh-my-opencode/senpi-task/model-chains"
import type { ConfigContext } from "."
import { builtinNames, EMPTY_REGISTRY, isModelId } from "./allowlist"
import { engineView, readEngineLayers } from "./engine"
import type { ConfigStatus, EngineView, RoutingEntry } from "./types"

export function byKind(
  diagnostics: readonly { readonly kind: OmoConfigDiagnostic["kind"] }[],
): ConfigStatus["diagnostics"] {
  const counts = new Map<OmoConfigDiagnostic["kind"], number>()
  for (const { kind } of diagnostics) counts.set(kind, (counts.get(kind) ?? 0) + 1)
  return [...counts].map(([kind, count]) => ({ kind, count }))
}

function routingEntries(entries: readonly ModelChainEntry[], names: ReadonlySet<string>): readonly RoutingEntry[] {
  return entries
    .filter((entry) => names.has(entry.name))
    .map((entry) => {
      const models = entry.rungs.map((rung) => rung.model)
      const chain = models.filter(isModelId)
      return {
        name: entry.name,
        source: entry.rungs.some((rung) => rung.source !== "built-in") ? "user" : "builtin",
        chain,
        ...(chain.length === models.length ? {} : { value_withheld: true as const }),
      }
    })
}

function shownEngine(view: EngineView): EngineView {
  const chains = Object.entries(view.retry.fallbackChains).filter(
    ([model, chain]) => isModelId(model) && chain.every(isModelId),
  )
  return { ...view, retry: { ...view.retry, fallbackChains: Object.fromEntries(chains) } }
}

export function configStatus(context: ConfigContext): ConfigStatus {
  const { sources, diagnostics, config } = loadOmoConfig({
    cwd: context.cwd,
    env: context.env,
    harness: "senpi",
    fileSystem: context.files,
  })
  const routing = describeModelChains(resolveModelReferences(config).view, EMPTY_REGISTRY)
  const builtin = builtinNames()
  const engine = readEngineLayers(context)
  return {
    files: sources.map(({ scope, exists, loaded }) => ({ scope, exists, loaded })),
    diagnostics: byKind(diagnostics),
    routing: {
      categories: routingEntries(routing.categories, builtin.categories),
      agents: routingEntries(routing.agents, builtin.agents),
    },
    engine: shownEngine(engineView(engine.global.document, engine.project.document)),
  }
}
