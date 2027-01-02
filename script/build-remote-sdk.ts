import { bundle, HEADER, type SdkOutput } from "./build-remote-sdk-bundle"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import nodePath, { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

// omo-ai's SDK subpaths, `omo-ai/remote` (omo#13413) and `omo-ai/sdk` (#15641): each entry bundled for node plus its
// declaration tree. TypeScript 7 has no
// JS compiler API, so no d.ts bundler runs here: tsc emits the tree each public surface (its `*-api.ts`) reaches,
// with every workspace package's exports mapped to their sources so the files it reaches are emitted too. Every specifier
// is then rewritten to the emitted file it names, with the `.js` a node ESM consumer needs, and a tree that still
// imports anything but `node:` built-ins (an npm dependency, the engine) is refused: the published types must resolve
// from omo-ai alone.

const root = fileURLToPath(new URL("..", import.meta.url))
const packages = join(root, "packages")
const lib = join(packages, "omo-native", "bin", "lib")

export const OUTPUTS: readonly SdkOutput[] = [
  // 586,603 at train 17 (f67b70b8af), measured: #15737's export map +92 B and its config-runtime import map +115 B (the
  // remote bundle embeds omo-ai's package.json), the rest train 17's remote-source growth.
  // 586,705 at omo train 2026-11-30 train 18b: 586,603 + 102 B from dev's #15715 (thread idempotency core); LEAD-ruled
  {
    name: "remote-sdk",
    entry: "remote-sdk.ts",
    external: ["#omo-thread-client-runtime"],
    api: "remote-sdk-api.ts",
    // 590,254 at train 20, measured = ruled: 589,987 + A1b +65 + (C) +65 + A1d +65 + #15805 +72 (import-map lines; LEAD-approved)
    // 390,008 with identifiers minified (dev 1c2d66af34, bun 1.4.4), measured: -200,246 B, the same inputs
    // 392,056 with #15819: dev's exact 390,008 (#15862, minified) + 2 KB margin so a version-string change doesn't trip it (LEAD)
    // 391,221 at train 21: 389,173 measured (#15714 -835 minified) + 2 KB margin (LEAD)
    // 392,367 with #15073, measured = ruled: dev 815131891a at 390,872 + 1,495 (the thread argument alias table, list
    // query/limit, set_model reasoning, create all_scope and their schema text the remote SDK carries; bun 1.4.5)
    // 384,354 with #16252 (#15812), measured: dev 319f9ab0ef at 392,040 -> 382,306 (-9,734; the thread refusal templates
    // load from the thread client sidecar omo-ai ships instead of shipping here) + 2 KB margin; bun 1.4.5
    // 387,129 with #16547 (#15901), measured: dev 051cf00cf7 at 383,440 -> 385,081 (+1,641; the threads.restart call, its
    // input checks and refusal shapes, and the in-use reading the remote SDK carries) + 2 KB margin; bun 1.4.5
    // 269,822 after extracting zero-dep thread contract constants: dev 80f7e45b43 at 386,561 -> 267,774 (-118,787 B,
    // dropping all 676 unused typebox modules) + 2 KB margin; bun 1.4.5
    // 274,131 with the local-API client re-vendored at omo-relay-daemon dbc3ff78 (the desktop's pin), measured: dev
    // 44cc283ba7 at 269,799 -> 272,083 (+2,284; hosted.sessions, the hand_link approval families and the session filter
    // the vendored client now carries) + 2 KB margin; bun 1.4.4
    // #14931: 273,124 -> 275,467 B for local routing and the lazy engine leg, plus 2 KiB version margin (Bun 1.5.0).
    // #18325: 275,904 -> 277,851 B to open a parked session by its id and to say why one is not reached, same margin.
    // #18348, #18353, #18354: 277,851 -> 280,713 B to keep the engine's words, to mark a command that may have run and to
    // clean up after an abort, same margin.
    ceiling: 282_761,
  } /* train 19: 586,705 + #15519 +940 + #14490 +2,210 + #15735 +54 + 78 B from #15794/#15725/dev (LEAD tolerance <100 B) */,
  // 1,256,607 at train 18 (#15762 f40497b4b6), measured: +8,261 B all train-brought, mostly #15762 enrollment grant and
  // device invite (enrollment-grant.ts +1,682, invite-sign-in.ts +1,324, codes.ts +1,041); #15737 adds 0 B to it.
  // 1,248,346 at train 17 (f67b70b8af), measured: the script entry with the config core loaded from the plugin/ the
  // package ships (#15737) instead of inlined; train 17's enroll, invite, account-core and thread-address-core growth in.
  {
    name: "omo-sdk",
    entry: "sdk.ts",
    api: "sdk-api.ts",
    // 1,257,848 at omo train 2026-11-30 train 18b: #15737's 1,256,607 + 1,241 B from dev's #14661 (device-service download
    // stall bound + body-length check in device-service-core, which omo-ai/sdk inlines); LEAD-ruled
    // 1,260,950 with #15449 on train 18b (8a819db78a), measured with bun 1.4.4: +3,102 B, #15449's config namespace shell
    // (the config.edit and config.revert call-table entries, input checks, refusal codes, config-write matrix line and
    // call answers); edit and revert run in the externalised config runtime, so their code adds nothing here
    // 1,261,351 at omo train 2026-11-30 train 19, measured = ruled exactly: 1,257,848 + #15745 +401 + #15449 +3,102 (LEAD-ruled)
    // 1,280,322 at omo train 2026-11-30 train 20, measured: 1,261,351 + A1b +111,935 + A1c +2,231 + (C) -102,530 (sign-in graph
    // externalised) + A1d +1,321 + #13660 +73 + #15805 -105 + #15702 +4,896 + #15709 +1,150 (LEAD-approved)
    // 865,629 with identifiers minified (dev 1c2d66af34, bun 1.4.4), measured: -414,693 B, the same inputs
    // 868,399 with #15819: dev's 865,629 + #15819 +722 (the absolute-path git resolver, minified) + 2 KB margin (LEAD)
    // 875,735 at train 21: 873,687 measured (#15729 + #15816 +7,336 minified) + 2 KB margin (LEAD)
    // 876,373 with #15073, measured = ruled: dev 815131891a at 875,439 + 934 (the thread argument alias table and the
    // new list, set_model and create inputs the omo SDK root carries; bun 1.4.5)
    // 877,169 with #15212 (#15881), measured: dev 35c279d6de at 876,373 + 796 (sync.recover's desktop surface: its
    // principal-matrix row +722 and the recovery membership reads +75 the omo SDK root carries; bun 1.4.5)
    ceiling: 877_169,
    external: [
      "#omo-sdk-account-runtime",
      "#omo-sdk-config-runtime",
      "#omo-sdk-custody-runtime",
      "#omo-sdk-sign-in-runtime",
      "#omo-thread-session-runtime",
      // installCore loads the install calls on first use from the bin/lib files omo-ai ships beside this bundle, so the
      // setup stream and its engine coverage never reach the root (#14960).
      "*/install-calls.js",
      "*/install-setup-calls.js",
      // The stopAll loader opens the sibling host module only on a daemon call.
      "*/sdk-daemon.js",
    ],
    define: { OMO_SDK_SCRIPT_BUNDLE: "true" },
  },
]
const typesDir = (output: SdkOutput): string => `${output.name}-types`
const SPECIFIER = /(from\s+|import\s*\(\s*)(["'])([^"']+)\2/g
const TYPES_REFERENCE = /\/\/\/\s*<reference\s+types="([^"]+)"\s*\/>/g

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isSource = (path: unknown): path is string =>
  typeof path === "string" && path.endsWith(".ts") && !path.endsWith(".d.ts")

/** The TypeScript source one export names: a path, or the `types`/`import` entry of a condition object. */
const exportSource = (target: unknown): string | undefined =>
  isRecord(target) ? [target["types"], target["import"]].find(isSource) : isSource(target) ? target : undefined

/** Every workspace package's export map as `paths`: each `@oh-my-opencode/*` subpath to the source file it names. */
const workspaceExports = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(packages).flatMap((dir) => {
      const file = join(packages, dir, "package.json")
      if (!existsSync(file)) return []
      const manifest: unknown = JSON.parse(readFileSync(file, "utf8"))
      if (!isRecord(manifest) || typeof manifest["name"] !== "string" || !isRecord(manifest["exports"])) return []
      const name = manifest["name"]
      if (!name.startsWith("@oh-my-opencode/")) return []
      return Object.entries(manifest["exports"]).flatMap(([key, target]) => {
        const source = exportSource(target)
        if (source === undefined) return []
        return [[key === "." ? name : `${name}/${key.slice(2)}`, join(packages, dir, source)]]
      })
    }),
  )

type Artifacts = Map<string, string>

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  )

const declarationOf = (out: string, source: string): string =>
  join(out, relative(packages, source)).replace(/\.ts$/, ".d.ts")

/** The emitted declaration a specifier of `file` names, or undefined when it names nothing in the tree. */
function emittedTarget(out: string, file: string, specifier: string, core: Record<string, string>): string | undefined {
  const mapped = core[specifier]
  if (mapped !== undefined) return [declarationOf(out, mapped)].find((candidate) => existsSync(candidate))
  if (!specifier.startsWith(".")) return undefined
  const base = resolve(dirname(file), specifier.replace(/\.(d\.ts|ts|js)$/, ""))
  return [`${base}.d.ts`, join(base, "index.d.ts")].find((candidate) => existsSync(candidate))
}

function relink(out: string, file: string, text: string, core: Record<string, string>): string {
  const unresolved: string[] = []
  for (const [, name] of text.matchAll(TYPES_REFERENCE)) if (name !== "node") unresolved.push(`types="${name}"`)
  const linked = text.replace(SPECIFIER, (whole, lead: string, quote: string, specifier: string) => {
    if (specifier.startsWith("node:")) return whole
    const target = emittedTarget(out, file, specifier, core)
    if (target === undefined) {
      unresolved.push(specifier)
      return whole
    }
    // A module specifier uses "/" on every OS; a Windows separator would turn `.\remote...` into an escape sequence.
    const path = relative(dirname(file), target)
      .split(sep)
      .join("/")
      .replace(/\.d\.ts$/, ".js")
    return `${lead}${quote}${path.startsWith(".") ? path : `./${path}`}${quote}`
  })
  if (unresolved.length > 0)
    throw new Error(
      `${relative(out, file)} imports ${unresolved.join(", ")}: omo-ai's published types must resolve from omo-ai alone`,
    )
  return linked
}

/**
 * The declaration tree `entries` reach, relinked, keyed by its path below `packages/` (`omo-native/remote-sdk-api.d.ts`).
 * Throws when a declaration still imports anything but a workspace source or a `node:` built-in.
 */
export async function emitDeclarations(entries: readonly string[]): Promise<Map<string, string>> {
  const scratch = mkdtempSync(join(tmpdir(), "omo-sdk-dts-"))
  const core = workspaceExports()
  try {
    const out = join(scratch, "out")
    const config = join(scratch, "tsconfig.json")
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: {
          declaration: true,
          emitDeclarationOnly: true,
          // Emit only: the package's own typecheck (packages/omo-native/tsconfig.json) proves these types. Checking here
          // would re-check the whole graph the factories reach under preserveSymlinks, where unrelated modules resolve apart.
          noCheck: true,
          allowImportingTsExtensions: true,
          skipLibCheck: true,
          strict: true,
          module: "esnext",
          moduleResolution: "bundler",
          target: "esnext",
          resolveJsonModule: true,
          // Without it tsc realpaths workspace links concurrently and, depending on which resolution wins, treats part of
          // device-service-core as an external library and skips its declarations: a different tree on every run.
          preserveSymlinks: true,
          types: ["bun-types"],
          typeRoots: [join(root, "node_modules", "@types"), join(root, "node_modules")],
          rootDir: packages,
          outDir: out,
          paths: Object.fromEntries(Object.entries(core).map(([specifier, file]) => [specifier, [file]])),
        },
        files: entries,
      }),
    )
    const tsc = Bun.spawn([join(root, "node_modules", ".bin", "tsc"), "-p", config], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(tsc.stdout).text(),
      new Response(tsc.stderr).text(),
      tsc.exited,
    ])
    if (code !== 0) throw new Error(`tsc declaration emit failed (${code}):\n${stdout}${stderr}`)
    return new Map(walk(out).map((file) => [relative(out, file), relink(out, file, readFileSync(file, "utf8"), core)]))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function declarations(output: SdkOutput): Promise<Artifacts> {
  const typesRoot = join(lib, typesDir(output))
  const artifacts: Artifacts = new Map()
  for (const [file, text] of await emitDeclarations([join(packages, "omo-native", output.api)]))
    artifacts.set(join(typesRoot, file), `${HEADER}${text}`)
  artifacts.set(
    join(lib, `${output.name}.generated.d.ts`),
    `${HEADER}export * from "./${typesDir(output)}/omo-native/${output.api.replace(/\.ts$/, ".js")}"\n`,
  )
  return artifacts
}

/**
 * Every path where what a commit ships differs from the build: an artifact git's index does not hold (missing, or written
 * but never added), one whose indexed bytes differ, or an indexed file in the types tree the build no longer emits. The
 * working tree is never read: an install's prepare build rewrites it, so it would always look current. Every key and
 * `typesRoot` come from `paths` (the platform's path module), so the types tree is judged with it too.
 */
export function staleArtifacts(
  artifacts: ReadonlyMap<string, string>,
  typesRoot: string,
  indexed: ReadonlyMap<string, string>,
  paths: typeof nodePath = nodePath,
): string[] {
  const inTypes = (file: string): boolean => {
    const below = paths.relative(typesRoot, file)
    return below !== "" && below !== ".." && !below.startsWith(`..${paths.sep}`) && !paths.isAbsolute(below)
  }
  const extra = new Set([...indexed.keys()].filter(inTypes))
  const differing = [...artifacts]
    .filter(([path, text]) => {
      extra.delete(path)
      return indexed.get(path) !== text
    })
    .map(([path]) => path)
  return [...differing, ...extra]
}

async function git(repo: string, args: readonly string[], input?: string): Promise<Buffer> {
  const run = Bun.spawn(["git", ...args], {
    cwd: repo,
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(run.stdout).arrayBuffer(),
    new Response(run.stderr).text(),
    run.exited,
  ])
  if (code !== 0) throw new Error(`git ${args[0]} failed (${code}): ${stderr}`)
  return Buffer.from(stdout)
}

/** The bytes git's index holds for every file under `dir`, keyed by absolute path: what a commit ships. */
export async function indexedFiles(repo: string, dir: string): Promise<Map<string, string>> {
  // `ls-files -s -z`: "<mode> <blob> <stage>\t<path>" per entry; the blobs' bytes come back from one cat-file batch.
  const entries = (await git(repo, ["ls-files", "-s", "-z", "--", relative(repo, dir)]))
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const tab = entry.indexOf("\t")
      return { blob: entry.slice(0, tab).split(" ")[1] ?? "", path: join(repo, entry.slice(tab + 1)) }
    })
  if (entries.length === 0) return new Map()
  const batch = await git(repo, ["cat-file", "--batch"], `${entries.map((e) => e.blob).join("\n")}\n`)
  const indexed = new Map<string, string>()
  let at = 0
  for (const { path } of entries) {
    const header = batch.indexOf(0x0a, at)
    const size = Number(batch.subarray(at, header).toString("utf8").split(" ")[2])
    indexed.set(path, batch.subarray(header + 1, header + 1 + size).toString("utf8"))
    at = header + 1 + size + 1
  }
  return indexed
}

/** Builds every SDK subpath, or with `check` throws naming each artifact git's index holds stale. */
export async function buildSdkBundles(check = false): Promise<void> {
  const indexed = check ? await indexedFiles(root, lib) : new Map<string, string>()
  const pluginRemote = join(packages, "omo-senpi/plugin/runtime/remote-sdk")
  if (check) for (const [path, text] of await indexedFiles(root, pluginRemote)) indexed.set(path, text)
  const stale: string[] = []
  for (const output of OUTPUTS) {
    const artifacts = await declarations(output)
    const built = await bundle(packages, output)
    artifacts.set(join(lib, `${output.name}.generated.js`), built)
    // Release stamping rebuilds this entry after the plugin. Keep both package layouts on the same bytes.
    if (output.name === "remote-sdk") artifacts.set(join(pluginRemote, "sdk.js"), built)
    if (check) {
      stale.push(...staleArtifacts(artifacts, join(lib, typesDir(output)), indexed))
      continue
    }
    rmSync(join(lib, typesDir(output)), { recursive: true, force: true })
    for (const [path, text] of artifacts) await Bun.write(path, text)
  }
  if (stale.length > 0) {
    const listed = stale.map((path) => relative(root, path)).join("\n  ")
    throw new Error(`SDK bundles are stale; run bun script/build-remote-sdk.ts\n  ${listed}`)
  }
}

if (import.meta.main) {
  await buildSdkBundles(process.argv.includes("--check"))
  console.log("SDK bundles are current.")
}
