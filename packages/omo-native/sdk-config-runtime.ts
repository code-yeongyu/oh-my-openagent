import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import type { RuntimeFileExports } from "../omo-senpi/src/components/omo-sdk/root/runtime-file.ts"
import { RUNTIME_STAMP } from "../omo-senpi/src/components/omo-sdk/runtime-stamp.ts"

// omo-ai/sdk's config core (#15737), account calls (A1b, design amendment 36), in-process sign-in and credential
// hand-over (A1d, with the 5.2 terminal check) are the runtime files the package's plugin already ships, not second
// copies in the script bundle. Each row's specifier is fixed here and resolves only
// through omo-ai's own package.json import map (the package scope of this bundle), never through the cwd, the env or a
// caller's path. Each file carries its plugin build's stamp and this bundle is built apart from it, so the loader takes
// a file only when its stamp is the one that build wrote beside it (stamp.json); otherwise it hands that same file over
// unchanged and the root's stamp check refuses it (internal_error, details.reason runtime_file_mismatch), with no other
// file tried.
const PLUGIN_RUNTIMES = {
  account: "#omo-sdk-account-runtime",
  config: "#omo-sdk-config-runtime",
  custody: "#omo-sdk-custody-runtime",
  signIn: "#omo-sdk-sign-in-runtime",
} as const

type PluginStamp = { readonly stamp?: unknown }

async function loadPluginRuntime<N extends keyof typeof PLUGIN_RUNTIMES>(row: N): Promise<RuntimeFileExports[N]> {
  const specifier = PLUGIN_RUNTIMES[row]
  const file = fileURLToPath(import.meta.resolve(specifier))
  const [loaded, written] = await Promise.all([
    import(specifier) as Promise<RuntimeFileExports[N]>,
    readFile(join(dirname(file), "stamp.json"), "utf8").then((text): PluginStamp => JSON.parse(text)),
  ])
  return loaded.RUNTIME_STAMP === written.stamp ? { ...loaded, RUNTIME_STAMP } : loaded
}

export const loadPluginConfigRuntime = (): Promise<RuntimeFileExports["config"]> => loadPluginRuntime("config")

export const loadPluginAccountRuntime = (): Promise<RuntimeFileExports["account"]> => loadPluginRuntime("account")

export const loadPluginCustodyRuntime = (): Promise<RuntimeFileExports["custody"]> => loadPluginRuntime("custody")

export const loadPluginSignInRuntime = (): Promise<RuntimeFileExports["signIn"]> => loadPluginRuntime("signIn")
