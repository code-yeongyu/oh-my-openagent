// script/codemode-entry-bundle.ts
// Bundles the staged codemode extension's entry into one file. As shipped, a start stats, reads, resolves and
// evaluates about 250 source files through the engine's extension importer. The source tree stays beside the bundle:
// the kernels start their workers, runners and preludes from it.
// Usage: bun script/codemode-entry-bundle.ts <staged codemode package>

import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { z } from "zod"
import { engineServedSpecifiers } from "./engine-sidecar-sources"

/** The one entry file, inside the staged package. */
export const CODEMODE_BUNDLE_REL_PATH = "dist/index.js"

const manifestSchema = z.looseObject({ pi: z.looseObject({ extensions: z.tuple([z.string()]) }) })

/** A bundled module's own location, so a file it loads beside itself is still found in the source tree. */
function withSourceLocation(source: string, fromBundle: string): string {
  const url = `new URL(${JSON.stringify(fromBundle)}, import.meta.url)`
  return source
    .replaceAll("import.meta.url", `${url}.href`)
    .replaceAll("import.meta.dirname", `process.getBuiltinModule("node:url").fileURLToPath(new URL(".", ${url}))`)
}

async function bundleCodemodeEntry(packageDir: string): Promise<void> {
  const manifestPath = join(packageDir, "package.json")
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")))
  const bundleDir = dirname(join(packageDir, CODEMODE_BUNDLE_REL_PATH))
  const result = await Bun.build({
    entrypoints: [join(packageDir, manifest.pi.extensions[0])],
    outdir: bundleDir,
    naming: "index.js",
    target: "bun",
    format: "esm",
    external: [...engineServedSpecifiers()],
    minify: { whitespace: true, syntax: true, identifiers: false },
    plugins: [
      {
        name: "codemode-source-location",
        setup(build) {
          build.onLoad({ filter: /[\\/]senpi-codemode[\\/]src[\\/].*\.ts$/ }, ({ path }) => ({
            contents: withSourceLocation(readFileSync(path, "utf8"), relative(bundleDir, path).split(sep).join("/")),
            loader: "ts",
          }))
        },
      },
    ],
  })
  if (result.outputs.length !== 1) throw new Error(`codemode bundled into ${result.outputs.length} files, expected 1`)
  const bundled = { ...manifest, pi: { ...manifest.pi, extensions: [`./${CODEMODE_BUNDLE_REL_PATH}`] } }
  writeFileSync(manifestPath, `${JSON.stringify(bundled, null, 2)}\n`)
}

if (import.meta.main) {
  const packageDir = process.argv[2]
  if (packageDir === undefined) throw new Error("usage: bun script/codemode-entry-bundle.ts <staged codemode package>")
  await bundleCodemodeEntry(packageDir)
}
