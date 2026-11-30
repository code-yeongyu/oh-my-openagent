// The config namespace's types, alone so a published type can name them without its implementation (omo-ai/sdk,
// #15641).
import type { OmoConfigDiagnosticKind, OmoConfigSourceScope } from "@oh-my-opencode/omo-config-core/report-kinds"
import type { OmoResult } from "../result"

/**
 * The configuration as the SDK reports it: each file by its scope, with whether it exists and loaded, and the load's
 * diagnostics by kind and count. A file's path and a diagnostic's text stay with the command a person runs (`omo
 * doctor`), which renders the same core's result in full.
 */
export type ConfigStatus = {
  readonly files: readonly {
    readonly scope: OmoConfigSourceScope
    readonly exists: boolean
    readonly loaded: boolean
  }[]
  readonly diagnostics: readonly { readonly kind: OmoConfigDiagnosticKind; readonly count: number }[]
}

export type ConfigApi = { readonly status: () => Promise<OmoResult<ConfigStatus>> }
