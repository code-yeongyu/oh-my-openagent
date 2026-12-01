import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { engine } from "@code-yeongyu/senpi/engine"

import type { EngineModelListing, EnginePort } from "./port"

// The senpi version this build pins (packages/omo-senpi/package.json), written in by the SDK runtime files' build; the
// source tree runs against its own installed pin and has none.
declare const OMO_SDK_SENPI_PIN: string
const BUILD_PIN = typeof OMO_SDK_SENPI_PIN === "string" ? OMO_SDK_SENPI_PIN : undefined

const ENGINE = "@code-yeongyu/senpi"

/** A senpi CalVer `YYYY.M.D` or `YYYY.M.D-N` as numbers; anything else is no version. */
const calver = (version: string): readonly number[] | undefined => {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:-(\d+))?$/.exec(version)
  return parts === null ? undefined : [parts[1], parts[2], parts[3], parts[4] ?? "0"].map(Number)
}

export function atLeast(installed: string | undefined, pin: string): boolean {
  const have = installed === undefined ? undefined : calver(installed)
  const need = calver(pin)
  if (have === undefined || need === undefined) return false
  const differs = have.findIndex((part, index) => part !== need[index])
  return differs === -1 || (have[differs] ?? 0) > (need[differs] ?? 0)
}

export function installedEngine(): string | undefined {
  let directory = dirname(fileURLToPath(import.meta.resolve(`${ENGINE}/engine`)))
  for (;;) {
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
      const { name, version } = manifest as { readonly name?: unknown; readonly version?: unknown }
      if (name === ENGINE) return typeof version === "string" ? version : undefined
    } catch {
      // No manifest at this level: keep walking up to the package root.
    }
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

/**
 * The engine port over the installed engine's exports. An engine older than the pin answers a typed refusal before any
 * call: its `models.list` may not know the `available` filter, and would list models a session cannot switch to.
 */
export function defaultEnginePort(
  pin: string | undefined = BUILD_PIN,
  installed: () => string | undefined = installedEngine,
  list: EnginePort["models"]["list"] = (input) => engine.models.list(input) as Promise<EngineModelListing>,
): EnginePort {
  return {
    models: {
      list: async (input) => {
        if (pin === undefined) return await list(input)
        const version = installed()
        if (atLeast(version, pin)) return await list(input)
        return {
          kind: "error",
          error: {
            code: "engine_outdated",
            message: `The installed engine (${version ?? "unknown version"}) is older than the ${pin} this omo build pins.`,
            details: { installed: version ?? null, required: pin },
          },
        }
      },
    },
  }
}
