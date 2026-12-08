import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"

import { toPortableBuildPath } from "./build-artifact.mjs"
import { buildEntry } from "./build-extension-entry.mjs"
import { extensionBuildPaths } from "./build-extension-locations.mjs"
import { sdkExternalSpecifiers } from "./build-extension-settings.mjs"
import { SDK_RUNTIME_FILES } from "./runtime-files.mjs"

const { packageRoot, repoRoot } = extensionBuildPaths

// The base externals of every SDK runtime file: node builtins, the wake sidecar the thread core carries like the thread SDK
// below (#14972), and the thread client sidecar, which the thread core loads on its first host operation (P1b size
// ruling: an external file takes bytes out, a dynamic import inside a file does not). The plugin manifest maps both to
// their shipped extensions. plugin/scripts/omo-sdk-static-set.mjs builds with the same list.
const OMO_SDK_EXTERNALS = [
  ...sdkExternalSpecifiers,
  "#omo-wake-runtime",
  "#omo-thread-client-runtime",
  "#omo-thread-session-runtime",
]

// Every SDK runtime file also leaves every OTHER SDK runtime file of the table external, lazy or not, so no file inlines
// another (slice P1c, #15031; review 6076881626).
export const runtimeFileExternals = (row, table = SDK_RUNTIME_FILES) => [
  ...OMO_SDK_EXTERNALS,
  ...table.filter((other) => other !== row).map((other) => other.specifier),
]

const rootRuntimeFile = (table = SDK_RUNTIME_FILES) => table.find((row) => !row.lazy)

/**
 * The one build of the SDK root runtime (`runtime/omo-sdk/sdk.js`). `keepMetafile` copies the bundler's metafile out
 * before it is removed: plugin/scripts/omo-sdk-static-set.mjs reads what this build keeps (#14950); `entry` lets its
 * control build one extra import on top of the same entry with the same settings.
 */
export function buildOmoSdkRuntime(output, buildDefines, { keepMetafile, entry } = {}) {
  return buildRuntimeFile(rootRuntimeFile(), output, buildDefines, { keepMetafile, entry })
}

/**
 * One SDK runtime file of the table, with that row's externals; `entry` overrides the row's entry for a control build.
 * `table` is the declaration the externals come from (a test passes a table with an added row).
 */
export function buildRuntimeFile(
  row,
  output,
  buildDefines,
  {
    keepMetafile,
    entry = resolve(packageRoot, row.entry),
    table = SDK_RUNTIME_FILES,
    metafileOnly = false,
    minify,
  } = {},
) {
  return buildEntry(entry, output, buildDefines, runtimeFileExternals(row, table), {
    keepMetafile,
    metafileOnly,
    ...(minify === undefined ? {} : { minify }),
  })
}

async function mapConcurrent(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const idx = next++
        results[idx] = await fn(items[idx], idx)
      }
    }),
  )
  return results
}

/**
 * Every SDK runtime file of `table` at `outputs[row.name]`, all with ONE build stamp (design lane ruling on PR 15116): a
 * digest of the build's defines and of every source any of the files is built from, so the same sources give the same
 * stamp (--check reproduces it) and a changed source gives a new one. The root compares it with what a loaded file
 * exports before using it. A first pass collects the sources from bun build's metafile (without minifying outputs that
 * pass 2 immediately overwrites); the second writes every file with the stamp.
 */
export async function buildSdkRuntimeFiles(
  outputs,
  buildDefines,
  table = SDK_RUNTIME_FILES,
  { concurrency = 1, minify } = {},
) {
  const pass1Inputs = await mapConcurrent(table, concurrency, (row) =>
    buildRuntimeFile(
      row,
      outputs[row.name],
      { ...buildDefines, OMO_SDK_RUNTIME_STAMP: "" },
      { table, metafileOnly: true },
    ),
  )
  const sources = new Set()
  for (const rowInputs of pass1Inputs) for (const input of rowInputs) sources.add(input)
  const stamp = await sourceStamp([...sources].sort(), buildDefines)
  const pass2Inputs = await mapConcurrent(table, concurrency, (row) =>
    buildRuntimeFile(row, outputs[row.name], { ...buildDefines, OMO_SDK_RUNTIME_STAMP: stamp }, { table, minify }),
  )
  const inputs = {}
  for (let idx = 0; idx < table.length; idx += 1) inputs[table[idx].name] = pass2Inputs[idx]
  await writeFile(sdkRuntimeStampPath(outputs), `${JSON.stringify({ stamp })}\n`)
  return inputs
}

/**
 * The build stamp beside the files it stamped: omo-ai/sdk's script root, bundled apart from them, reads it to take a
 * file of the installed plugin only when that file comes from the plugin's own build (#15737). Every row's file is in
 * the one runtime/omo-sdk directory, so any of the build's outputs locates it, whichever rows the table has.
 */
export const sdkRuntimeStampPath = (outputs) => join(dirname(Object.values(outputs)[0]), "stamp.json")

async function sourceStamp(sources, buildDefines) {
  const hash = createHash("sha256").update(JSON.stringify(buildDefines))
  for (const source of sources)
    hash
      .update(toPortableBuildPath(source))
      .update("\0")
      .update(await readFile(resolve(repoRoot, source)))
  return hash.digest("base64url")
}
