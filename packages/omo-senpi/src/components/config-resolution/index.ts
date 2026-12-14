import {
  loadOmoConfig,
  resolveHomeDir,
  resolveModelReferences,
  resolveUserOmoConfigPath,
  type LoadOmoConfigOptions,
  type LoadOmoConfigResult,
  type OmoConfig,
  type OmoConfigDiagnostic,
  type OmoConfigEnv,
  type OmoModelReferenceDiagnostic,
} from "@oh-my-opencode/omo-config-core"
import { resolveAgentPromptAppends } from "@oh-my-opencode/senpi-task/prompt-append"

export type SenpiPromptAppendDiagnostic = {
  readonly kind: "prompt_append"
  readonly message: string
  readonly path: string
}

export type SenpiConfigDiagnostic = OmoConfigDiagnostic | OmoModelReferenceDiagnostic

export type SenpiOmoConfigResult = Omit<LoadOmoConfigResult, "config" | "diagnostics"> & {
  readonly config: OmoConfig
  readonly diagnostics: readonly SenpiConfigDiagnostic[]
}

/** Loads the profile-selected Senpi view and expands shared model catalog entries for task consumers. */
export function loadSenpiOmoConfig(options: LoadOmoConfigOptions = {}): SenpiOmoConfigResult {
  const { harness: _ignoredHarness, ...loadOptions } = options
  const loaded = loadOmoConfig({ ...loadOptions, harness: "senpi" })
  const resolvedModels = resolveModelReferences(loaded.config)
  return {
    ...loaded,
    config: resolvedModels.view,
    diagnostics: [
      ...loaded.diagnostics,
      ...resolvedModels.diagnostics,
      ...unresolvableAgentModelDiagnostics(resolvedModels.view),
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

/**
 * Resolves the `agents.<name>.prompt_append` `file://` references of a loaded Senpi config for the agent table.
 * The config view keeps the reference: every reader of `loadSenpiOmoConfig` (the feedback report among them) sees
 * the value as written, and only the task engine, which composes the personas, holds the file's content. Each value
 * resolves in the roots of the layer that carries it (OpenCode-edition parity for the read itself).
 */
export function resolveSenpiAgentPromptAppends(
  loaded: SenpiOmoConfigResult,
  options: { readonly cwd: string; readonly env?: OmoConfigEnv },
): {
  readonly appends: Readonly<Record<string, string>>
  readonly diagnostics: readonly SenpiPromptAppendDiagnostic[]
} {
  const env = options.env ?? process.env
  const resolved = resolveAgentPromptAppends(loaded.config, {
    projectDir: options.cwd,
    homeDir: resolveHomeDir(env),
    layers: loaded.layers,
    fallbackPath: resolveUserOmoConfigPath(env),
    env,
  })
  return {
    appends: resolved.appends,
    diagnostics: resolved.diagnostics.map(({ path, message }) => ({ kind: "prompt_append", path, message })),
  }
}
