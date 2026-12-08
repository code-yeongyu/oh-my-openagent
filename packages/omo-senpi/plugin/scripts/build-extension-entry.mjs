import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, rm } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { attachBuildMarker, minifyBundle, normalizeBuiltinImports } from "./build-artifact.mjs"
import { extensionBuildPaths, threadSdkEntryPath } from "./build-extension-locations.mjs"
import { builtinModuleNames, digestSettingsFor, externalSpecifiers } from "./build-extension-settings.mjs"
import { SDK_RUNTIME_FILES } from "./runtime-files.mjs"

const { scriptDir, packageRoot, repoRoot } = extensionBuildPaths
export const buildScriptPath = fileURLToPath(new URL("./build-extension.mjs", import.meta.url))

export function resolveBunExecutable(platform = process.platform) {
  return platform === "win32" ? "bun.exe" : "bun"
}

// The marker already hashes the CLI and artifact helper. The extracted recipe owners are
// not bundler inputs, so explicitly hash their names and source bytes into the same digest.
const recipeFiles = [
  "build-extension-asset-sources.mjs",
  "build-extension-core.mjs",
  "build-extension-entry.mjs",
  "build-extension-locations.mjs",
  "build-extension-outputs.mjs",
  "build-extension-sdk.mjs",
  "build-extension-settings.mjs",
  "runtime-files.mjs",
  "persona-artifacts.mjs",
]

/** The build marker's settings for a file built with `externals`: the bundler settings and the recipe files' digest. */
export async function buildSettingsFor(externals) {
  return JSON.stringify([digestSettingsFor(externals, builtinModuleNames), await recipeDigest()])
}

async function recipeDigest() {
  const hash = createHash("sha256")
  for (const file of recipeFiles) {
    hash
      .update(file)
      .update("\0")
      .update(await readFile(join(scriptDir, file)))
      .update("\0")
  }
  return hash.digest("base64url")
}

// `assets`: the entry imports files (the Loro wasm) through Bun's file loader, which is a second output
// that --outfile cannot write; --outdir with fixed names puts the entry at `output` and each asset beside it.
export async function buildEntry(
  entry,
  output,
  buildDefines,
  externals = externalSpecifiers,
  { assets = false, keepMetafile, metafileOnly = false, minify = minifyBundle } = {},
) {
  await mkdir(dirname(output), { recursive: true })
  const metafile = `${output}.meta.json`
  const target = assets
    ? ["--outdir", dirname(output), "--entry-naming", basename(output), "--asset-naming", "[name].[ext]"]
    : ["--outfile", output]
  const sdkRow = SDK_RUNTIME_FILES.find((row) => resolve(packageRoot, row.entry) === entry)
  // Keep the config sidecar within its byte ceiling without touching the config schema or other runtimes.
  const compactConfig = sdkRow?.name === "config"
  try {
    runBuildCommand(resolveBunExecutable(), [
      "build",
      entry,
      "--target",
      "node",
      "--format",
      "esm",
      ...target,
      "--minify-syntax",
      "--minify-whitespace",
      ...(compactConfig ? ["--minify-identifiers"] : []),
      `--metafile=${metafile}`,
      ...Object.entries(buildDefines).flatMap(([name, value]) => ["--define", `${name}=${JSON.stringify(value)}`]),
      ...externals.flatMap((specifier) => ["--external", specifier]),
    ])
    if (metafileOnly) {
      const metadata = JSON.parse(await readFile(metafile, "utf8"))
      if (keepMetafile !== undefined) await copyFile(metafile, keepMetafile)
      return Object.keys(metadata.inputs ?? {})
    }
    await normalizeBuiltinImports(output, builtinModuleNames)
    await minify(output, entry === threadSdkEntryPath || sdkRow !== undefined, compactConfig)
    const inputs = await attachBuildMarker({
      output,
      entry,
      metafile,
      buildDefines,
      repoRoot,
      buildSettings: await buildSettingsFor(externals),
      buildScriptPath,
    })
    // Kept only for a build that succeeded, so a failed build's own error is what the caller sees.
    if (keepMetafile !== undefined) await copyFile(metafile, keepMetafile)
    return inputs
  } finally {
    await rm(metafile, { force: true })
  }
}

export function runBuildCommand(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
