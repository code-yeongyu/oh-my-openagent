import type { ResourceLoader, SettingsManager } from "@code-yeongyu/senpi"

import { senpiBarrel } from "../../lazy/senpi-barrel"
import { refuseUnlistedProviderRequest } from "../../provider-request-gate"

export type ChildResourceLoaderOptions = {
  readonly onProviderRequest?: () => void
  // omo.json task.allowedProviders, read at every provider request this child sends (omo#10378).
  readonly allowedProviders?: () => readonly string[] | undefined
  readonly cwd: string
  readonly agentDir?: string
  readonly settingsManager: SettingsManager
  readonly systemPrompt?: string
  // Tools an engine-owned worker may run without asking (its own task tools); the preset itself is left to the
  // permission system's resolver.
  readonly allowTools?: readonly string[]
}

// Use senpi's own loader as the single source of truth for builtin extensions, but suppress every
// discovered path/resource. This matches a process child launched with --no-extensions while never
// re-running the parent's agentDir/project extensions (including omo-senpi itself) in-process.
export function createChildResourceLoader(options: ChildResourceLoaderOptions): ResourceLoader {
  const senpi = senpiBarrel()
  return new senpi.DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir ?? senpi.getAgentDir(),
    settingsManager: options.settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...(options.onProviderRequest === undefined && options.allowedProviders === undefined
      ? {}
      : {
          extensionFactories: [
            (pi) => {
              pi.on("before_provider_request", (event, eventCtx) => {
                refuseUnlistedProviderRequest(event, options.allowedProviders?.(), eventCtx)
                options.onProviderRequest?.()
              })
            },
          ],
        }),
    ...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
    extensionsOverride: (loaded) => {
      // Process children are launched with --no-ask-user. Set the same builtin flag before the
      // AgentSession consumes the loaded extension set so ask_user remains parent-only.
      loaded.runtime.flagValues.set("no-ask-user", true)
      if (options.allowTools !== undefined && options.allowTools.length > 0) {
        loaded.runtime.flagValues.set("permission", options.allowTools.map((tool) => `${tool}=allow`).join(","))
      }
      return loaded
    },
  })
}
