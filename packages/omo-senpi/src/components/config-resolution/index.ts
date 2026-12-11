import {
  loadOmoConfig,
  resolveHomeDir,
  resolveModelReferences,
  resolveUserOmoConfigPath,
  type LoadOmoConfigOptions,
  type LoadOmoConfigResult,
  type OmoConfig,
  type OmoConfigDiagnostic,
  type OmoModelReferenceDiagnostic,
} from "@oh-my-opencode/omo-config-core"
import {
  findPromptAppendConfigPath,
  promptAppendFailureMessage,
  resolvePromptAppend,
} from "@oh-my-opencode/senpi-task/prompt-append"

export type SenpiPromptAppendDiagnostic = {
  readonly kind: "prompt_append"
  readonly message: string
  readonly path: string
}

export type SenpiConfigDiagnostic = OmoConfigDiagnostic | OmoModelReferenceDiagnostic | SenpiPromptAppendDiagnostic

export type SenpiOmoConfigResult = Omit<LoadOmoConfigResult, "config" | "diagnostics"> & {
  readonly config: OmoConfig
  readonly diagnostics: readonly SenpiConfigDiagnostic[]
}

/** Loads the profile-selected Senpi view and expands shared model catalog entries for task consumers. */
export function loadSenpiOmoConfig(options: LoadOmoConfigOptions = {}): SenpiOmoConfigResult {
  const { harness: _ignoredHarness, ...loadOptions } = options
  const loaded = loadOmoConfig({ ...loadOptions, harness: "senpi" })
  const resolvedModels = resolveModelReferences(loaded.config)
  const env = options.env ?? process.env
  const resolvedAppends = resolveAgentPromptAppends(
    resolvedModels.view,
    { projectDir: options.cwd ?? process.cwd(), homeDir: resolveHomeDir(env) },
    loaded.layers,
    resolveUserOmoConfigPath(env),
  )
  return {
    ...loaded,
    config: resolvedAppends.config,
    diagnostics: [
      ...loaded.diagnostics,
      ...resolvedModels.diagnostics,
      ...unresolvableAgentModelDiagnostics(resolvedModels.view),
      ...resolvedAppends.diagnostics,
    ],
  }
}

// Native resolves an agent model only as `provider/model` (senpi-task agent-model-registry parseModel);
// a bare id that is not a `models` catalog key is skipped there, and the builtin chain runs instead (#11763).
// Catalog keys are already expanded in `view`, so any bare id left here is one Native will ignore.
function unresolvableAgentModelDiagnostics(view: OmoConfig): readonly OmoModelReferenceDiagnostic[] {
  const diagnostics: OmoModelReferenceDiagnostic[] = []
  for (const [name, definition] of Object.entries(view.agents ?? {})) {
    if (definition === undefined) continue
    if (definition.model !== undefined && !isProviderModel(definition.model)) {
      diagnostics.push(bareAgentModel(`agents.${name}.model`, definition.model))
    }
    definition.models?.forEach((entry, index) => {
      const model = typeof entry === "string" ? entry : entry.model
      if (!isProviderModel(model)) diagnostics.push(bareAgentModel(`agents.${name}.models.${index}`, model))
    })
  }
  return diagnostics
}

function isProviderModel(model: string): boolean {
  const separator = model.indexOf("/")
  return separator > 0 && separator < model.length - 1
}

function bareAgentModel(path: string, model: string): OmoModelReferenceDiagnostic {
  return {
    kind: "validation",
    path,
    message: `${path}: "${model}" is ignored because it names no provider; write it as provider/model (for example anthropic/${model}) or as a key of \`models\`.`,
  }
}

// OpenCode-edition parity (`mergeAgentConfig` resolves `prompt_append` at merge time): expand
// `file://` references here, at the one config seam every live consumer reads, so a reference never
// reaches a child spawn verbatim. A failure is reported as a diagnostic and the agent's append is
// dropped, so one broken value neither stops the others from loading nor replaces the base persona.
function resolveAgentPromptAppends(
  config: OmoConfig,
  roots: { readonly projectDir: string; readonly homeDir: string },
  layers: LoadOmoConfigResult["layers"],
  fallbackPath: string,
): { readonly config: OmoConfig; readonly diagnostics: readonly SenpiPromptAppendDiagnostic[] } {
  const agents = config.agents
  if (agents === undefined) return { config, diagnostics: [] }
  const diagnostics: SenpiPromptAppendDiagnostic[] = []
  const resolved: Record<string, (typeof agents)[string]> = {}
  for (const [name, definition] of Object.entries(agents)) {
    const value = definition.prompt_append
    if (value === undefined || !value.startsWith("file://")) {
      resolved[name] = definition
      continue
    }
    const resolution = resolvePromptAppend(value, roots)
    if (resolution.ok) {
      resolved[name] = { ...definition, prompt_append: resolution.value }
      continue
    }
    diagnostics.push({
      kind: "prompt_append",
      message: promptAppendFailureMessage(name, value, resolution.reason, resolution.targetPath),
      path: findPromptAppendConfigPath(layers, name, value, fallbackPath),
    })
    const { prompt_append: _unresolved, ...base } = definition
    resolved[name] = base
  }
  return { config: { ...config, agents: resolved }, diagnostics }
}
