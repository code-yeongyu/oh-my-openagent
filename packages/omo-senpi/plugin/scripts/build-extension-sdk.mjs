import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

import { attachBuildMarker, minifyBundle, normalizeBuiltinImports, toPortableBuildPath } from "./build-artifact.mjs"
import {
  buildEntry,
  buildScriptPath,
  buildSettingsFor,
  resolveBunExecutable,
  runBuildCommand,
} from "./build-extension-entry.mjs"
import { extensionBuildPaths } from "./build-extension-locations.mjs"
import { builtinModuleNames, sdkExternalSpecifiers } from "./build-extension-settings.mjs"
import { SDK_RUNTIME_CHUNK_FILE, SDK_RUNTIME_CHUNKS, SDK_RUNTIME_FILES } from "./runtime-files.mjs"

const { pluginRoot, packageRoot, repoRoot } = extensionBuildPaths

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

/**
 * Every SDK runtime file of `table` at `outputs[row.name]`, all with ONE build stamp (design lane ruling on PR 15116): a
 * digest of the build's defines and of every source any of the files is built from, so the same sources give the same
 * stamp (--check reproduces it) and a changed source gives a new one. The root compares it with what a loaded file
 * exports before using it. A first pass collects the sources; the second writes every file with the stamp.
 *
 * The files are ONE bun --splitting build (#15857): what two or more files share (the account core, the contract, zod)
 * is emitted once, as chunks every file imports by a static relative import inside runtime/omo-sdk/, so no row loads a
 * module through anything but its own file. Each chunk's name carries the build stamp, so a chunk of another build is
 * never the file this build's files import: a mixed install fails to load, typed, and never runs mixed code. stamp.json
 * lists the chunks; the installer, the freshness check and the payload check read that list.
 */
export async function buildSdkRuntimeFiles(
  outputs,
  buildDefines,
  table = SDK_RUNTIME_FILES,
  { minify = minifyBundle } = {},
) {
  const unstamped = await buildSplitRuntimeFiles(
    outputs,
    { ...buildDefines, OMO_SDK_RUNTIME_STAMP: "" },
    table,
    "",
    minify,
  )
  const sources = new Set([...Object.values(unstamped.inputs).flat(), ...unstamped.chunkInputs])
  const stamp = await sourceStamp([...sources].sort(), buildDefines)
  const built = await buildSplitRuntimeFiles(
    outputs,
    { ...buildDefines, OMO_SDK_RUNTIME_STAMP: stamp },
    table,
    stamp,
    minify,
  )
  await writeFile(sdkRuntimeStampPath(outputs), `${JSON.stringify({ stamp, chunks: built.chunks })}\n`)
  return { ...built.inputs, [SDK_RUNTIME_CHUNKS.name]: built.chunkInputs }
}

// The bundler's chunk names (chunk-<content hash>.js), before the stamp is added to them.
const BUNDLER_CHUNK = /^chunk-[a-z0-9]+\.js$/

/**
 * The names the shipped files import from each chunk, read from the bundler's whitespace-minified output: a chunk keeps
 * exports only some file imports, since the bundler also exports to the chunks it dropped as unreached. A chunk loaded
 * by import() is read by property, so it maps to `null`: every export kept.
 */
export function chunkNamesImported(texts) {
  const used = new Map()
  const add = (chunk, names) => {
    if (used.get(chunk) === null) return
    if (names === null) used.set(chunk, null)
    else used.set(chunk, new Set([...(used.get(chunk) ?? []), ...names]))
  }
  for (const text of texts.values()) {
    for (const [, clause, chunk] of text.matchAll(/(?:import|export)\{([^}]*)\}from"\.\/(chunk-[a-z0-9]+\.js)"/g))
      add(
        chunk,
        clause
          .split(",")
          .filter(Boolean)
          .map((entry) => entry.trim().split(/\s+as\s+/)[0]),
      )
    // A bare `import"./chunk"` runs the chunk for its effects and reads no name.
    for (const [, chunk] of text.matchAll(/import"\.\/(chunk-[a-z0-9]+\.js)"/g)) add(chunk, [])
    for (const [, chunk] of text.matchAll(/import\("\.\/(chunk-[a-z0-9]+\.js)"\)/g)) add(chunk, null)
  }
  return used
}

/** A chunk's export clause without the names no shipped file imports; any other file is returned as it is. */
export function pruneChunkExports(text, used) {
  if (used === null || used === undefined) return text
  return text.replace(/export\{([^}]*)\};?(\s*)$/, (_clause, entries, tail) => {
    const kept = entries
      .split(",")
      .filter((entry) =>
        used.has(
          entry
            .trim()
            .split(/\s+as\s+/)
            .at(-1),
        ),
      )
      .join(",")
    return `${kept === "" ? "" : `export{${kept}};`}${tail}`
  })
}

async function buildSplitRuntimeFiles(outputs, buildDefines, table, stamp, minify) {
  const outDir = dirname(Object.values(outputs)[0])
  const work = await mkdtemp(join(tmpdir(), "omo-sdk-runtime-split-"))
  try {
    const entries = join(work, "entries")
    const out = join(work, "out")
    await mkdir(entries, { recursive: true })
    // Each row is built through a one-line entry named for its output, so every file lands in one directory and the
    // relative imports between them hold in the shipped runtime/omo-sdk/.
    const wrappers = new Map()
    for (const row of table) {
      const wrapper = join(entries, `${basename(row.output, ".js")}.ts`)
      await writeFile(
        wrapper,
        `export * from ${JSON.stringify(toPortableBuildPath(resolve(packageRoot, row.entry)))}\n`,
      )
      wrappers.set(basename(row.output), row)
    }
    const externals = [...OMO_SDK_EXTERNALS, ...table.map((row) => row.specifier)]
    const metafile = join(work, "meta.json")
    runBuildCommand(resolveBunExecutable(), [
      "build",
      ...[...wrappers.keys()].map((name) => join(entries, name.replace(/\.js$/, ".ts"))),
      "--target",
      "node",
      "--format",
      "esm",
      "--splitting",
      "--outdir",
      out,
      "--entry-naming",
      "[name].[ext]",
      "--chunk-naming",
      "chunk-[hash].[ext]",
      "--minify-syntax",
      "--minify-whitespace",
      // The names the files and chunks import from each other are minified here, together; terser, run per file
      // below, keeps every name a file imports or exports.
      "--minify-identifiers",
      `--metafile=${metafile}`,
      ...Object.entries(buildDefines).flatMap(([name, value]) => ["--define", `${name}=${JSON.stringify(value)}`]),
      ...externals.flatMap((specifier) => ["--external", specifier]),
    ])
    const meta = JSON.parse(await readFile(metafile, "utf8"))
    const repoInputs = (inputs) => Object.keys(inputs ?? {}).filter((input) => !isSplitWrapperInput(input, work))
    const files = new Map(
      Object.entries(meta.outputs).map(([key, output]) => [
        basename(key),
        {
          output,
          inputs: repoInputs(output.inputs),
          kept: repoInputs(output.inputs).filter((input) => (output.inputs[input]?.bytesInOutput ?? 0) > 0),
        },
      ]),
    )
    // A file's chunks: those it reaches by static imports, or, with `lazy`, by the import() calls the bundler kept too.
    const reach = (name, lazy, seen = new Set()) => {
      if (seen.has(name)) return seen
      seen.add(name)
      for (const edge of files.get(name)?.output.imports ?? [])
        if ((lazy || edge.kind !== "dynamic-import") && files.has(basename(edge.path)))
          reach(basename(edge.path), lazy, seen)
      return seen
    }
    // The bundler also emits chunks no file imports (an empty one, a re-export nobody reads); they never ship.
    const shipped = new Set([...wrappers.keys()].flatMap((name) => [...reach(name, true)]))
    const chunkName = (name) => name.replace(/\.js$/, `-${stamp.slice(0, 16)}.js`)
    const rename = new Map(
      [...files.keys()]
        .filter((name) => BUNDLER_CHUNK.test(name) && shipped.has(name))
        .map((name) => [name, chunkName(name)]),
    )
    // The first pass only collects the sources the stamp digests; it writes nothing.
    const write = stamp !== ""
    const texts = new Map()
    for (const name of shipped) texts.set(name, await readFile(join(out, name), "utf8"))
    const used = chunkNamesImported(texts)
    if (write) {
      await mkdir(outDir, { recursive: true })
      for (const name of await readdir(outDir)) if (SDK_RUNTIME_CHUNK_FILE.test(name)) await rm(join(outDir, name))
    }
    if (write)
      for (const name of shipped) {
        const path = join(out, name)
        const text = pruneChunkExports(texts.get(name), used.get(name))
        await writeFile(path, text)
        await normalizeBuiltinImports(path, builtinModuleNames)
        await minify(path, true)
        texts.set(name, await readFile(path, "utf8"))
      }
    // Minification can drop imports. Prune against what actually ships, before stamping links and hashing files.
    const finalImports = chunkNamesImported(texts)
    const buildSettings = await buildSettingsFor(externals)
    for (const [name, { inputs }] of files) {
      if (!write || !shipped.has(name)) continue
      const path = join(out, name)
      let text = pruneChunkExports(texts.get(name), finalImports.get(name))
      for (const [from, to] of rename) text = text.replaceAll(`./${from}`, `./${to}`)
      await writeFile(path, text)
      const finalName = rename.get(name) ?? name
      const outputMeta = join(work, `${finalName}.meta.json`)
      await writeFile(outputMeta, JSON.stringify({ inputs: Object.fromEntries(inputs.map((input) => [input, {}])) }))
      const row = wrappers.get(name)
      await attachBuildMarker({
        output: path,
        entry:
          row === undefined ? resolve(pluginRoot, "runtime", "omo-sdk", finalName) : resolve(packageRoot, row.entry),
        metafile: outputMeta,
        buildDefines,
        repoRoot,
        buildSettings,
        buildScriptPath,
      })
      await writeFile(row === undefined ? join(outDir, finalName) : outputs[row.name], await readFile(path))
    }
    // A file's inputs are its own and those of every chunk it reaches by its static imports.
    const inputs = {}
    for (const [name, row] of wrappers)
      inputs[row.name] = [...new Set([...reach(name, false)].flatMap((file) => files.get(file).inputs))].sort()
    const chunks = [...rename.values()].sort()
    // The modules that keep bytes in a chunk: the shared-chunks row's kept list (runtime-files.mjs SDK_RUNTIME_CHUNKS).
    const chunkInputs = [...new Set([...rename.keys()].flatMap((name) => files.get(name).kept))].sort()
    return { inputs, chunks, chunkInputs }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

/**
 * Whether a metafile input is one of the build's own one-line entry wrappers (written under `<work>/entries/` and deleted
 * when the build ends) rather than a repo source. The bundler names a wrapper in whatever form the platform hands back:
 * a realpath (`/private/var/...` for macOS's `/var/...` tmpdir), a path relative to the repo, or an absolute path on
 * another Windows drive. The work directory's own name is unique per build, so the wrapper is matched by that name and
 * `entries/`, with separators normalised, never by a resolved-path prefix (#16421).
 */
export const isSplitWrapperInput = (input, work) => {
  const segments = (path) => path.replaceAll("\\", "/").split("/")
  const workName = segments(work).at(-1)
  const parts = segments(input)
  return parts.some((part, index) => part === workName && parts[index + 1] === "entries")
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
