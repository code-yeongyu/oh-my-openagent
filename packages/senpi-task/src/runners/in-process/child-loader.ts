import type { ResourceLoader, SettingsManager } from "@code-yeongyu/senpi"

import { senpiBarrel } from "../../lazy/senpi-barrel"
import {
  refuseCompactionWhenEngineCannotEnforce,
  refuseUnlistedProviderRequest,
  type EngineRefusalProbe,
} from "../../provider-request-gate"
import type { ChildSpec } from "../in-process"
import { readChildContextFiles } from "./child-context-files"

export type ChildResourceLoaderOptions = {
  readonly onProviderRequest?: () => void
  // omo.json task.allowedProviders, read at every provider request this child sends (omo#10378).
  readonly allowedProviders?: () => readonly string[] | undefined
  // Whether the engine refuses a request the gate throws on; absent, the loaded engine is asked.
  readonly engineRefusesProviderRequests?: EngineRefusalProbe
  // Stops a compaction in flight; called when the gate refuses a request, since a refused request may be a compaction
  // summary, which aborting the turn does not reach.
  readonly stopCompaction?: () => void
  readonly cwd: string
  readonly agentDir?: string
  readonly settingsManager: SettingsManager
  readonly systemPrompt?: string
  // Tools an engine-owned worker may run without asking (its own task tools); the preset itself is left to the
  // permission system's resolver.
  readonly allowTools?: readonly string[]
  // Absent, the child reads no instruction files natively.
  readonly contextFiles?: ChildSpec["contextFiles"]
}

// Use senpi's own loader as the single source of truth for builtin extensions, but suppress every
// discovered path/resource. This matches a process child launched with --no-extensions while never
// re-running the parent's agentDir/project extensions (including omo-senpi itself) in-process.
export function createChildResourceLoader(options: ChildResourceLoaderOptions): ResourceLoader {
  const senpi = senpiBarrel()
  const { cwd, contextFiles, settingsManager } = options
  const agentDir = options.agentDir ?? senpi.getAgentDir()
  return new senpi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    // The loader's own walk starts at the child's cwd, which for an isolated child is a clone without its parents.
    noContextFiles: true,
    ...(contextFiles === undefined || contextFiles === "denied"
      ? {}
      : {
          agentsFilesOverride: () => ({
            agentsFiles: readChildContextFiles({ cwd, agentDir, settingsManager, ...contextFiles }),
          }),
        }),
    ...(options.onProviderRequest === undefined && options.allowedProviders === undefined
      ? {}
      : {
          extensionFactories: [
            (pi) => {
              pi.on("before_provider_request", (event, eventCtx) => {
                try {
                  refuseUnlistedProviderRequest(
                    event,
                    options.allowedProviders?.(),
                    eventCtx,
                    options.engineRefusesProviderRequests,
                  )
                } catch (refusal) {
                  options.stopCompaction?.()
                  throw refusal
                }
                options.onProviderRequest?.()
              })
              pi.on("session_before_compact", () =>
                refuseCompactionWhenEngineCannotEnforce(
                  options.allowedProviders?.(),
                  options.engineRefusesProviderRequests,
                ),
              )
            },
          ],
        }),
    ...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
    extensionsOverride: (loaded) => {
      // Process children are launched with --no-ask-user. Set the same builtin flag before the
      // AgentSession consumes the loaded extension set so ask_user remains parent-only.
      loaded.runtime.flagValues.set("no-ask-user", true)
      if (contextFiles === "denied") {
        loaded.runtime.flagValues.set("pi-rules-disabled", true)
        loaded.runtime.flagValues.set("no-nested-agents", true)
      }
      if (options.allowTools !== undefined && options.allowTools.length > 0) {
        loaded.runtime.flagValues.set("permission", options.allowTools.map((tool) => `${tool}=allow`).join(","))
      }
      return loaded
    },
  })
}
