import {
  loadOmoConfig,
  type OmoConfigDiagnostic,
  type OmoConfigEnv,
  type OmoConfigSource,
} from "@oh-my-opencode/omo-config-core"
import { failure } from "../access"
import { ok, type OmoResult } from "../result"
import type { ConfigApi, ConfigFileSystemPort, ConfigStatus } from "./types"

export type { ConfigApi, ConfigFileSystemPort, ConfigStatus }

function byKind(diagnostics: readonly OmoConfigDiagnostic[]): ConfigStatus["diagnostics"] {
  const counts = new Map<OmoConfigDiagnostic["kind"], number>()
  for (const { kind } of diagnostics) counts.set(kind, (counts.get(kind) ?? 0) + 1)
  return [...counts].map(([kind, count]) => ({ kind, count }))
}

export function createConfigApi(options: {
  readonly cwd: string
  readonly env: OmoConfigEnv
  readonly fileSystem?: ConfigFileSystemPort
}): ConfigApi {
  return {
    async status() {
      try {
        const { sources, diagnostics } = loadOmoConfig({
          cwd: options.cwd,
          env: options.env,
          harness: "senpi",
          ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
        })
        return ok({
          files: sources.map(({ scope, exists, loaded }) => ({ scope, exists, loaded })),
          diagnostics: byKind(diagnostics),
        })
      } catch (error) {
        return failure(error)
      }
    },
  }
}
