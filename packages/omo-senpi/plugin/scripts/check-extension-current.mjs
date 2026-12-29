import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"

import { buildExtension, extensionBuildPaths, resolveOutputs, sdkRuntimeStampPath } from "./build-extension-core.mjs"
import { checkGeneratedOutputInventory } from "./check-generated-output-inventory.mjs"
import { SDK_RUNTIME_CHUNK_FILE, sdkRuntimeChunkPaths } from "./runtime-files.mjs"

/**
 * Compares the current outputs against an independent reproduction of the build. By default the
 * reproduction is built into a fresh temp root and removed afterwards (the CLI `--check` path).
 * `options.expectedRoot` names an already-built reproduction root (laid out like a build into an
 * empty directory) so callers that check many output trees against the same sources build it once;
 * that root is read only and left in place.
 *
 * The checked set is the build's own (#9568): every file the reproduction wrote is compared with its current
 * counterpart, located through the same `resolveOutputs` table the build writes with, so an output the build gains is
 * checked without being listed here. Outputs in the canonical plugin tree must also be declared in the
 * regenerable-artifact inventory, which the release and scanners use to find build outputs outside Git.
 */
export async function checkExtensionCurrent(options = {}) {
  const current = resolveOutputs(options)
  for (const path of outputPathsOf(current).values())
    if ((await readOutput(path)) === undefined) return { ok: false, reason: "missing-output", output: path }
  const ownsReproduction = options.expectedRoot === undefined
  const tempRoot = ownsReproduction ? await mkdtemp(join(tmpdir(), "omo-senpi-build-check-")) : options.expectedRoot
  try {
    const reproduction = resolveOutputs({ outputPath: join(tempRoot, "omo.js") })
    if (ownsReproduction) await buildExtension({ outputPath: reproduction.output })
    const pairs = await outputPairs(current, reproduction, tempRoot)
    const content = await outputsCurrent(pairs)
    if (!content.ok) return content
    const stray = await strayChunk(current, reproduction)
    if (stray !== undefined) return { ok: false, reason: "stale-output", output: stray }
    if (isCanonical(current)) {
      const undeclared = checkGeneratedOutputInventory(
        extensionBuildPaths.repoRoot,
        pairs.map(([path]) => path),
      )
      if (undeclared !== undefined) return undeclared
    }
    return { ok: true, ...current }
  } finally {
    if (ownsReproduction) await rm(tempRoot, { recursive: true, force: true })
  }
}

/**
 * `[current, expected]` for every file the reproduction wrote. A file `resolveOutputs` names maps to the same key in the
 * current layout: every entry, the SDK runtime stamp, and each companion the build writes beside its owning entry
 * (`companionOutputs`), so a companion is compared in its owner's current directory. The SDK runtime files' shared
 * chunks (#15857) are named by the reproduction's stamp.json and paired beside the current stamp. Any other file (an
 * output the build gained without a key) maps to the same relative path beside the current main entry, where it is
 * reported missing until it is named.
 */
async function outputPairs(current, reproduction, reproductionRoot) {
  const named = new Map()
  const currentPaths = outputPathsOf(current)
  for (const [key, path] of outputPathsOf(reproduction)) named.set(path, currentPaths.get(key))
  const currentChunkDir = dirname(currentPaths.get("sdkRuntimeStamp"))
  for (const name of await sdkRuntimeChunkNames(reproduction))
    named.set(join(chunkDir(reproduction), name), join(currentChunkDir, name))
  const pairs = []
  for (const expected of await filesUnder(reproductionRoot))
    pairs.push([named.get(expected) ?? join(dirname(current.output), relative(reproductionRoot, expected)), expected])
  return pairs
}

function chunkDir(outputs) {
  return dirname(sdkRuntimeStampPath(outputs.sdkRuntimeOutputs))
}

async function sdkRuntimeChunkNames(outputs) {
  const stamp = await readFile(sdkRuntimeStampPath(outputs.sdkRuntimeOutputs), "utf8")
  return sdkRuntimeChunkPaths(stamp).map((path) => basename(path))
}

/** A chunk file beside the current runtime files that the reproduction's stamp.json does not list (#15857). */
async function strayChunk(current, reproduction) {
  const listed = new Set(await sdkRuntimeChunkNames(reproduction))
  const name = (await readdir(chunkDir(current))).find((file) => SDK_RUNTIME_CHUNK_FILE.test(file) && !listed.has(file))
  return name === undefined ? undefined : join(chunkDir(current), name)
}

/** Each output path by a stable key: the `resolveOutputs` field, a `sdkRuntimeOutputs.<row>` row, or the SDK stamp. */
function outputPathsOf(outputs) {
  const paths = new Map()
  for (const [key, value] of Object.entries(outputs)) {
    if (typeof value === "string") paths.set(key, value)
    else for (const [row, path] of Object.entries(value)) paths.set(`${key}.${row}`, path)
  }
  paths.set("sdkRuntimeStamp", sdkRuntimeStampPath(outputs.sdkRuntimeOutputs))
  return paths
}

function isCanonical(outputs) {
  if (outputs.output !== join(extensionBuildPaths.pluginRoot, "extensions", "omo.js")) return false
  const canonical = outputPathsOf(resolveOutputs({}))
  return [...outputPathsOf(outputs)].every(([key, path]) => canonical.get(key) === path)
}

/**
 * Byte equality, pair by pair: a bundle's build marker covers its source and body digests, so two builds of the same
 * sources are byte-identical, and every staged asset is a copy of its source.
 */
export async function outputsCurrent(pairs) {
  for (const [current, expected] of pairs) {
    const bytes = await readOutput(current)
    if (bytes === undefined) return { ok: false, reason: "missing-output", output: current }
    if (!bytes.equals(await readFile(expected))) return { ok: false, reason: "stale-output", output: current }
  }
  return { ok: true }
}

async function filesUnder(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
}

async function readOutput(path) {
  try {
    return await readFile(path)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}
