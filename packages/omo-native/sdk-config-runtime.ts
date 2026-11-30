import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import type { RuntimeFileExports } from "../omo-senpi/src/components/omo-sdk/root/runtime-file.ts"
import { RUNTIME_STAMP } from "../omo-senpi/src/components/omo-sdk/runtime-stamp.ts"

// omo-ai/sdk's config core is the runtime file the package's plugin already ships (#15737), not a second copy in the
// script bundle. That file carries its plugin build's stamp and this bundle is built apart from it, so the loader takes
// the file only when its stamp is the one that build wrote beside it (stamp.json); otherwise it hands the file over
// unchanged and the root's own stamp check refuses it, as it refuses a file another build put on disk.
const SPECIFIER = "#omo-sdk-config-runtime"

type PluginStamp = { readonly stamp?: unknown }

export async function loadPluginConfigRuntime(): Promise<RuntimeFileExports["config"]> {
  const file = fileURLToPath(import.meta.resolve(SPECIFIER))
  const [loaded, written] = await Promise.all([
    import(SPECIFIER) as Promise<RuntimeFileExports["config"]>,
    readFile(join(dirname(file), "stamp.json"), "utf8").then((text): PluginStamp => JSON.parse(text)),
  ])
  return loaded.RUNTIME_STAMP === written.stamp ? { ...loaded, RUNTIME_STAMP } : loaded
}
