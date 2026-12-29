#!/usr/bin/env bun
// script/build-omo-binary.ts
// Builds the per-target compiled omo release binaries. Each binary is a single
// bare executable whose sidecar parity set is embedded as compile-time assets
// (see EMBEDDED-RUNTIME CONTRACT in .omo/plans/bun-compile-release-binaries.md).

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { engineSidecarSources, resolvePackageDir, senpiPackageDir, type SidecarSource } from "./engine-sidecar-sources"
import {
  bundledShellRelPaths,
  compressedShellEntry,
  stageBundledShell,
  type BundledShellInputs,
} from "./bundled-shell-sidecar"
import { CLAUDE_CODE_PIN_REL_PATH, claudeCodePinFor } from "./claude-code-pin"
import nativeFixture from "./release-binary-native-fixture.json"
import { RELEASE_COMPILE_ARGS, senpiWorkerCompileArgs } from "./senpi-worker-compile"
import {
  parseBuildInfo,
  resolveEngineBuildStamp,
  type EngineBuildStamp,
  type OmoBuildInfo,
} from "../packages/omo-native/build-info"
import {
  compileDefinesForOmoBinary,
  omoBinaryEngineStamp,
  readSenpiPackageJson,
  releaseEngineBuildStamp,
} from "./engine-build-defines"
import type { EmbeddedManifestEntry } from "../packages/omo-native/compile-runtime"
import { keychainHelperPayload, stageKeychainHelper } from "./release-keychain-helper-target"
import {
  desktopEngineTarget,
  engineTrustHelperTarget,
  gitJobHelperTarget,
  memoryFileHelperTarget,
  stageCompiledDesktopEngine,
  stageCompiledEngineTrustHelper,
  stageCompiledGitJobHelper,
  stageCompiledMemoryFileHelper,
} from "./release-desktop-engine-target"
import { EMBEDDED_PAYLOAD_ROOT, RUNTIME_MANIFEST_REL_PATH } from "./embedded-payload-naming"
import {
  RUNTIME_CAPABILITIES_FILE,
  runtimeCapabilitiesText,
} from "@oh-my-opencode/account-core/keychain-helper/runtime-capabilities"
import { reportEmbeddedPayload } from "./embedded-payload-probe"
import { CODEMODE_BUNDLE_REL_PATH } from "./codemode-entry-bundle"

export { compileDefinesForOmoBinary, reportEmbeddedPayload }
export type { EmbeddedPayloadReport } from "./embedded-payload-probe"
export {
  EMBEDDED_PAYLOAD_ROOT,
  embeddedNameForRelPath,
  relPathForEmbeddedName,
  RUNTIME_MANIFEST_REL_PATH,
} from "./embedded-payload-naming"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "..")
const compileEntry = join(repoRoot, "packages", "omo-native", "compile-entry.ts")
const CODEMODE_PAYLOAD_DIR = "node_modules/@code-yeongyu/senpi-codemode"

/**
 * Hard per-binary size budget (275 MiB). It exists to keep the download and install of one
 * platform binary small: every install, `omo update` and CI smoke fetches the full binary, so
 * growth is a user-facing cost, not just a storage one. A release that crosses it fails loud
 * rather than shipping a quietly larger download. Raised from 150 MiB for 5.1.26, when linux-x64
 * reached 157.6 MB. Raised to 182 MiB for 5.1.38: 5.1.37's linux-x64 binary measured 173,365,216 bytes
 * (5.1.35: 162,899,424). Bun 1.4.3's runtime alone accounts for +9,482,752 bytes of that (an empty
 * `bun build --compile --target=bun-linux-x64`: 81,315,296 bytes on 1.4.2, 90,798,048 on 1.4.3); senpi
 * 2026.10.16 -> 2026.10.19 adds about 1.25 MB. 182 MiB is the measured size plus about 10% headroom.
 * Raised to 200 MiB for 5.1.50: 5.1.49's linux-x64 binary measured 200,001,712 bytes (5.1.48:
 * 181,217,248) and 5.1.49 was not published. Bun 1.4.4's runtime accounts for +18,325,712 bytes of that
 * (an empty `bun build --compile --target=bun-linux-x64`: 90,798,048 bytes on 1.4.3, 109,123,760 on
 * 1.4.4; v5.1.48 rebuilt with 1.4.4 already measures 199,542,960); the compiled JS graph added +409,318
 * and the embedded payload +49,434, which together make up the +18,784,464.
 * Raised to 210 MiB after the 5.1.67 publish failed: its linux-x64 and linux-x64-baseline binaries measured
 * 209,889,456 bytes (5.1.66's linux-x64: 209,664,176), +225,280 in one release and 174,256 bytes (0.08%)
 * over 200 MiB. 210 MiB keeps a hard ceiling with about 5% headroom over that size.
 * `reportBinaryHeadroom` warns well before the next crossing.
 * Raised to 260 MiB for the bytecode build (#13440; Q 2026-11-14: a modest increase is fine). Full release builds of
 * one head, plain vs `--bytecode-depth=1`: linux-x64 212,482,224 -> 255,277,232 bytes (+42.8 MB), darwin-arm64
 * 180,917,090 -> 224,046,434. Full-depth bytecode was 288,950,448 on linux-x64, over this budget, for almost no extra
 * speed (darwin-arm64 `--version` p50: plain 214 ms, depth 1 33 ms, full 31 ms).
 * Raised to 275 MiB after the 5.1.134 publish failed: its linux-x64 and linux-x64-baseline binaries measured
 * 272,828,592 bytes, 198,832 bytes (0.07%) over 260 MiB. 5.1.132's linux-x64 already measured 272,459,952 (0.16 MiB
 * headroom, warned); the senpi 2026.12.16-3 pin plus that release's code added 368,640. Every other target stayed
 * under (windows-x64 262,756,864; musl 240,121,256; windows-arm64 246,260,224). 275 MiB keeps a hard ceiling with
 * about 5.4% headroom over linux-x64, the same margin the 210 MiB raise kept.
 */
export const MAX_BINARY_BYTES = 275 * 1024 * 1024

/** Below this much headroom under the budget, the build warns so growth is seen a release ahead. */
export const BINARY_HEADROOM_WARN_BYTES = 5 * 1024 * 1024

export interface NativePrebuild {
  readonly fileStem: (typeof NATIVE_FILE_STEMS)[number]
  readonly packageName: string
  readonly pin: string
  readonly host: string
}

export interface ReleaseBinaryTarget {
  /** Release asset platform slug, e.g. `darwin-arm64`. */
  readonly target: string
  /** `bun build --compile --target=` value. */
  readonly bunTarget: string
  /** Coarse OS family used for the executable suffix. */
  readonly os: "darwin" | "linux" | "windows"
  /** Release asset file name. */
  readonly binaryName: string
  /** Pinned engine version (@code-yeongyu/senpi). */
  readonly enginePin: string
  /** Native addon files upstream promises for this target. */
  readonly nativePrebuilds: readonly NativePrebuild[]
}

const nativeFixtureTargets = z.record(
  z.string(),
  z.object({
    available: z.boolean(),
    prebuildHost: z.string().min(1).nullable(),
  }),
)
const nativeFixtureSchema = z.object({
  $comment: z.string(),
  generatedAt: z.string(),
  prebuilds: z.object({
    senpi_pty: z.object({
      packageName: z.literal("@code-yeongyu/senpi-pty"),
      targets: nativeFixtureTargets,
    }),
    senpi_grep: z.object({
      packageName: z.literal("@code-yeongyu/senpi"),
      targets: nativeFixtureTargets,
    }),
  }),
})

function readEnginePin(): string {
  // packages/omo-native is the npm channel that ships the engine, so its pin is
  // authoritative for the binary channel too (both stay lockstep).
  const nativePackage = JSON.parse(readFileSync(join(repoRoot, "packages", "omo-native", "package.json"), "utf8")) as {
    dependencies?: Record<string, string>
  }
  const pin = nativePackage.dependencies?.["@code-yeongyu/senpi"]
  if (pin === undefined) {
    throw new Error("packages/omo-native/package.json does not pin @code-yeongyu/senpi")
  }
  return pin
}

const ENGINE_PIN = readEnginePin()

// Own map - deliberately NOT script/build-binaries.ts:20-33, whose windows-arm64
// entry maps to bun-windows-x64 (emulation). Release binaries ship TRUE arm64.
const TARGET_DEFINITIONS: readonly (readonly [string, ReleaseBinaryTarget["os"], string])[] = [
  ["darwin-arm64", "darwin", "bun-darwin-arm64"],
  ["darwin-x64", "darwin", "bun-darwin-x64"],
  ["darwin-x64-baseline", "darwin", "bun-darwin-x64-baseline"],
  ["linux-x64", "linux", "bun-linux-x64"],
  ["linux-x64-baseline", "linux", "bun-linux-x64-baseline"],
  ["linux-arm64", "linux", "bun-linux-arm64"],
  ["linux-x64-musl", "linux", "bun-linux-x64-musl"],
  ["linux-x64-musl-baseline", "linux", "bun-linux-x64-musl-baseline"],
  ["linux-arm64-musl", "linux", "bun-linux-arm64-musl"],
  ["windows-x64", "windows", "bun-windows-x64"],
  ["windows-x64-baseline", "windows", "bun-windows-x64-baseline"],
  ["windows-arm64", "windows", "bun-windows-arm64"],
]

const NATIVE_FILE_STEMS = ["senpi_pty", "senpi_grep"] as const

/** Validates the per-package fixture. The engine and its native packages are published in lockstep at one version. */
export function loadReleaseBinaryTargets(input: unknown, enginePin = ENGINE_PIN): readonly ReleaseBinaryTarget[] {
  const fixture = nativeFixtureSchema.parse(input)
  return TARGET_DEFINITIONS.map(([target, os, bunTarget]) => {
    const nativePrebuilds: NativePrebuild[] = []
    for (const fileStem of NATIVE_FILE_STEMS) {
      const prebuild = fixture.prebuilds[fileStem]
      const entry = prebuild.targets[target]
      if (entry === undefined) {
        throw new Error(`release-binary-native-fixture.json: ${fileStem} is missing target ${target}`)
      }
      if (!entry.available) continue
      if (entry.prebuildHost === null) {
        throw new Error(`release-binary-native-fixture.json: ${fileStem} ${target} is available without a prebuildHost`)
      }
      nativePrebuilds.push({
        fileStem,
        packageName: prebuild.packageName,
        pin: enginePin,
        host: entry.prebuildHost,
      })
    }
    return {
      target,
      bunTarget,
      os,
      binaryName: os === "windows" ? `omo-${target}.exe` : `omo-${target}`,
      enginePin,
      nativePrebuilds,
    }
  })
}

export const RELEASE_BINARY_TARGETS = loadReleaseBinaryTargets(nativeFixture)

/** Stamped sibling package.json the engine reads for its version contract. */
export function createStampedPackageJson(
  omoAiVersion: string,
  buildInfo?: OmoBuildInfo,
  engineBuild?: EngineBuildStamp,
): string {
  if (buildInfo !== undefined) {
    return `${JSON.stringify({ name: "omo", version: omoAiVersion, omoBuild: buildInfo }, null, 2)}\n`
  }
  if (engineBuild !== undefined && engineBuild.scheme === "epoch") {
    return `${JSON.stringify({ name: "omo", version: omoAiVersion, engineBuild }, null, 2)}\n`
  }
  return `${JSON.stringify({ name: "omo", version: omoAiVersion }, null, 2)}\n`
}

/** Lists every file under `stageDir` as sorted POSIX-relative paths. */
export function collectStagedFiles(stageDir: string): string[] {
  const collected: string[] = []
  const walk = (currentDir: string): void => {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        walk(entryPath)
      } else if (entry.isFile()) {
        collected.push(relative(stageDir, entryPath).split(sep).join("/"))
      }
    }
  }
  walk(stageDir)
  return collected.sort()
}

export type RuntimeManifestEntry = Readonly<EmbeddedManifestEntry>

export interface RuntimeManifest {
  readonly omoAiVersion: string
  readonly enginePin: string
  readonly manifestSha: string
  readonly buildInfo?: OmoBuildInfo
  readonly engineBuild?: EngineBuildStamp
  readonly entries: readonly RuntimeManifestEntry[]
}

function sha256OfFile(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

/** Builds the embedded runtime manifest for a staged payload directory. */
export async function buildRuntimeManifest(
  stageDir: string,
  options: {
    readonly omoAiVersion: string
    readonly enginePin: string
    readonly buildInfo?: OmoBuildInfo
    readonly engineBuild?: EngineBuildStamp
  },
): Promise<RuntimeManifest> {
  const entries: RuntimeManifestEntry[] = collectStagedFiles(stageDir)
    .filter((relPath) => relPath !== RUNTIME_MANIFEST_REL_PATH)
    .map((relPath) => {
      const absolutePath = join(stageDir, ...relPath.split("/"))
      const stats = statSync(absolutePath)
      return {
        relPath,
        sha256: sha256OfFile(absolutePath),
        // Native addons must extract executable even from non-executable source
        // archives or build hosts that do not expose POSIX permission bits.
        mode: relPath.startsWith("native/prebuilds/") ? 0o755 : stats.mode & 0o777,
        size: stats.size,
        ...(relPath.endsWith(".zst") ? compressedShellEntry(relPath, readFileSync(absolutePath)) : undefined),
      }
    })
  const releaseEngineBuild =
    options.engineBuild !== undefined && options.engineBuild.scheme === "epoch" ? options.engineBuild : undefined
  const digestPayload =
    options.buildInfo === undefined
      ? releaseEngineBuild === undefined
        ? { omoAiVersion: options.omoAiVersion, enginePin: options.enginePin, entries }
        : { omoAiVersion: options.omoAiVersion, enginePin: options.enginePin, engineBuild: releaseEngineBuild, entries }
      : { omoAiVersion: options.omoAiVersion, enginePin: options.enginePin, buildInfo: options.buildInfo, entries }
  const manifestSha = createHash("sha256").update(JSON.stringify(digestPayload)).digest("hex")
  if (options.buildInfo !== undefined) {
    return {
      omoAiVersion: options.omoAiVersion,
      enginePin: options.enginePin,
      manifestSha,
      buildInfo: options.buildInfo,
      entries,
    }
  }
  if (releaseEngineBuild !== undefined) {
    return {
      omoAiVersion: options.omoAiVersion,
      enginePin: options.enginePin,
      manifestSha,
      engineBuild: releaseEngineBuild,
      entries,
    }
  }
  return { omoAiVersion: options.omoAiVersion, enginePin: options.enginePin, manifestSha, entries }
}

/**
 * The embedded runtime-manifest.json. `releaseTarget` names the release asset this binary was built as
 * (musl / baseline included) so `omo update` fetches the same flavor; it is outside the payload digest.
 */
export function runtimeManifestFileContent(manifest: RuntimeManifest, releaseTarget: string): string {
  return `${JSON.stringify({ marker: "OMO_RUNTIME_MANIFEST_V1", ...manifest, releaseTarget })}\n`
}

/** Fails loud when a compiled binary exceeds the per-binary size budget. */
export function assertBinarySizeBudget(
  target: string,
  binaryPath: string,
  options: { readonly maxBytes?: number } = {},
): void {
  const maxBytes = options.maxBytes ?? MAX_BINARY_BYTES
  const size = statSync(binaryPath).size
  if (size > maxBytes) {
    throw new Error(
      `release binary size budget exceeded for ${target}: ${size} bytes > ${maxBytes} bytes (${binaryPath})`,
    )
  }
}

/**
 * One line per target with its headroom under the budget. Under BINARY_HEADROOM_WARN_BYTES the line is a
 * GitHub Actions warning annotation, so a target drifting toward the budget shows up on the run summary.
 */
export function reportBinaryHeadroom(
  target: string,
  size: number,
  options: { readonly maxBytes?: number; readonly warnBytes?: number } = {},
): string {
  const maxBytes = options.maxBytes ?? MAX_BINARY_BYTES
  const warnBytes = options.warnBytes ?? BINARY_HEADROOM_WARN_BYTES
  const headroom = maxBytes - size
  const mib = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(2)
  const detail = `${target}: ${size} bytes, ${mib(headroom)} MiB headroom under the ${mib(maxBytes)} MiB budget`
  return headroom < warnBytes
    ? `::warning::release binary near its size budget, ${detail}`
    : `release binary size ${detail}`
}

// Mirrors PAYLOAD_DIRECTORIES / PAYLOAD_FILES in script/build-omo-native.ts (locked by build-omo-binary.test.ts).
export const PLUGIN_PAYLOAD_DIRECTORIES = ["extensions", "skills", "skills-conditional", "runtime"] as const
export const PLUGIN_PAYLOAD_FILES = [
  "package.json",
  "CHANGELOG.md",
  "README.md",
  "NOTICE",
  "LICENSE",
  "daemon-launch-spec.json",
  "telemetry-schema.json",
  "telemetry-schema.omo-cloud.json",
] as const

const EXPORT_HTML_KEEP = new Set([
  "template.html",
  "template.css",
  "template.js",
  "vendor/marked.min.js",
  "vendor/highlight.min.js",
])

function shouldStageFile(relPath: string): boolean {
  if (relPath.endsWith(".map")) return false
  if (relPath.startsWith("theme/")) return relPath.endsWith(".json")
  if (relPath.startsWith("assets/")) return relPath.endsWith(".png")
  if (relPath.startsWith("export-html/")) {
    return EXPORT_HTML_KEEP.has(relPath.slice("export-html/".length))
  }
  return true
}

function copyTree(from: string, to: string, payloadRelPath: string, staged: Set<string>): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const sourcePath = join(from, entry.name)
    const targetPath = join(to, entry.name)
    const relPath = `${payloadRelPath}/${entry.name}`
    if (entry.isDirectory()) {
      copyTree(sourcePath, targetPath, relPath, staged)
    } else if (entry.isFile()) {
      if (!shouldStageFile(relPath)) continue
      mkdirSync(dirname(targetPath), { recursive: true })
      copyFileSync(sourcePath, targetPath)
      chmodSync(targetPath, statSync(sourcePath).mode & 0o777)
      staged.add(relPath)
    }
  }
}

function stageSource(source: SidecarSource, stageDir: string, staged: Set<string>): void {
  if (!existsSync(source.from)) {
    if (source.required) {
      throw new Error(`missing required sidecar source: ${source.from}`)
    }
    return
  }
  const targetPath = join(stageDir, ...source.to.split("/"))
  if (statSync(source.from).isDirectory()) {
    mkdirSync(targetPath, { recursive: true })
    copyTree(source.from, targetPath, source.to, staged)
    return
  }
  if (!shouldStageFile(source.to)) return
  mkdirSync(dirname(targetPath), { recursive: true })
  copyFileSync(source.from, targetPath)
  chmodSync(targetPath, statSync(source.from).mode & 0o777)
  staged.add(source.to)
}

/**
 * The payload-relative paths the built binary for `target` must embed:
 * engine sidecars UNION plugin payload UNION native prebuilds UNION stamped package.json.
 * Native files come from the fixture, even when they must be fetched at staging time.
 */
export function resolveExpectedSidecarRelPaths(target: ReleaseBinaryTarget, shell?: BundledShellInputs): string[] {
  const relPaths = new Set<string>(["package.json"])
  const collectFrom = (from: string, to: string): void => {
    if (!existsSync(from)) return
    if (!statSync(from).isDirectory()) {
      if (shouldStageFile(to)) relPaths.add(to)
      return
    }
    for (const relPath of collectStagedFiles(from)) {
      const payloadRelPath = `${to}/${relPath}`
      if (shouldStageFile(payloadRelPath)) relPaths.add(payloadRelPath)
    }
  }
  for (const source of engineSidecarSources()) collectFrom(source.from, source.to)
  relPaths.add(`${CODEMODE_PAYLOAD_DIR}/${CODEMODE_BUNDLE_REL_PATH}`)
  // The staged plugin is build-omo-native's payload allowlist, not the whole
  // source plugin dir (mirrors PAYLOAD_* in script/build-omo-native.ts).
  const pluginDir = join(repoRoot, "packages", "omo-senpi", "plugin")
  for (const name of PLUGIN_PAYLOAD_DIRECTORIES) {
    collectFrom(join(pluginDir, name), `plugin/${name}`)
  }
  for (const name of PLUGIN_PAYLOAD_FILES) {
    collectFrom(join(pluginDir, name), `plugin/${name}`)
  }
  collectFrom(join(pluginDir, "scripts", "install.mjs"), "plugin/scripts/install.mjs")
  for (const entry of target.nativePrebuilds) {
    relPaths.add(nativePrebuildRelPath(entry))
  }
  const desktopEngine = desktopEngineTarget(target.target).payload
  if (desktopEngine !== null) relPaths.add(desktopEngine)
  const keychainHelper = keychainHelperPayload(target.target)
  if (keychainHelper !== null) relPaths.add(keychainHelper)
  const trustHelper = engineTrustHelperTarget(target.target).payload
  if (trustHelper !== null) relPaths.add(trustHelper)
  const gitJobHelper = gitJobHelperTarget(target.target).payload
  if (gitJobHelper !== null) relPaths.add(gitJobHelper)
  const memoryFileHelper = memoryFileHelperTarget(target.target).payload
  if (memoryFileHelper !== null) relPaths.add(memoryFileHelper)
  for (const relPath of bundledShellRelPaths(target.target, shell)) relPaths.add(relPath)
  return [...relPaths].sort()
}

function runCommand(command: string, args: readonly string[], cwd: string): void {
  const result = spawnSync(command, [...args], { cwd, stdio: "inherit" })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status ?? 1}`)
  }
}

function runCommandCaptured(command: string, args: readonly string[], cwd: string): string {
  const result = spawnSync(command, [...args], { cwd, encoding: "utf8" })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed with exit code ${result.status ?? 1}:\n${result.stdout}\n${result.stderr}`,
    )
  }
  return result.stdout
}

/**
 * bun reports the bundled module count as `bundle <n> modules`. The engine
 * graph is ~4000 modules; an entry whose senpi import lost static traceability
 * (const indirection, runtime-resolved URL) bundles ~7. If the line cannot be
 * parsed at all the build fails rather than guessing - a bun output format
 * change must be a loud failure, not a silently engine-less binary.
 */
export function parseBundledModuleCount(bunBuildOutput: string): number | undefined {
  const match = /bundle\s+(\d+)\s+modules/.exec(bunBuildOutput)
  return match === null ? undefined : Number.parseInt(match[1]!, 10)
}

/** Floor far below the ~4000-module engine graph, far above the ~7-module launcher-only graph. */
export const ENGINE_MINIMUM_MODULES = 1000

export function assertEngineGraphBundled(bunBuildOutput: string): number {
  const modules = parseBundledModuleCount(bunBuildOutput)
  if (modules === undefined) {
    throw new Error(
      `could not read the bundled module count from bun's output - refusing to ship a binary whose engine graph may be missing:\n${bunBuildOutput}`,
    )
  }
  if (modules < ENGINE_MINIMUM_MODULES) {
    throw new Error(
      `only ${modules} modules were bundled (expected >= ${ENGINE_MINIMUM_MODULES}): the senpi engine graph is missing from the binary. The compile entry's engine import must stay an inline string literal - bun does not trace import() through consts or runtime-resolved URLs.`,
    )
  }
  return modules
}

function stagePluginPayload(stageDir: string, staged: Set<string>): void {
  const pluginStageRoot = mkdtempSync(join(tmpdir(), "omo-plugin-stage-"))
  try {
    const pluginStage = join(pluginStageRoot, "plugin")
    runCommand("bun", ["run", "script/build-omo-native.ts", "--output", pluginStage], repoRoot)
    stageSource({ from: pluginStage, to: "plugin", required: true }, stageDir, staged)
  } finally {
    rmSync(pluginStageRoot, { recursive: true, force: true })
  }
}

function nativePrebuildRelPath(entry: Pick<NativePrebuild, "fileStem" | "host">): string {
  return `native/prebuilds/${entry.host}/${entry.fileStem}.${entry.host}.node`
}

function resolveNativePackageDir(packageName: string): string | undefined {
  if (packageName === "@code-yeongyu/senpi") return senpiPackageDir
  const packageDir = resolvePackageDir(packageName)
  // The installed engine currently declares senpi-pty through this npm alias.
  return (
    packageDir ?? (packageName === "@code-yeongyu/senpi-pty" ? resolvePackageDir("@earendil-works/pi-pty") : undefined)
  )
}

/**
 * Fails when an installed package ships an addon for a host the fixture does not promise. Without this, a host that
 * upstream starts to ship stays out of the binary and the engine silently runs without the addon.
 */
export function assertNativeFixtureCoversShippedPrebuilds(
  input: unknown,
  resolvePackage: (packageName: string) => string | undefined = resolveNativePackageDir,
): void {
  const { prebuilds } = nativeFixtureSchema.parse(input)
  for (const fileStem of NATIVE_FILE_STEMS) {
    const { packageName, targets } = prebuilds[fileStem]
    const packageDir = resolvePackage(packageName)
    // Staging takes a promised addon from the registry when the installed package has none.
    if (packageDir === undefined || !existsSync(join(packageDir, "native", "prebuilds"))) continue
    const promised = new Set(Object.values(targets).map((entry) => (entry.available ? entry.prebuildHost : null)))
    const unpromised = readdirSync(join(packageDir, "native", "prebuilds"))
      .filter((host) => existsSync(join(packageDir, nativePrebuildRelPath({ fileStem, host }))) && !promised.has(host))
      .sort()
    if (unpromised.length > 0) {
      throw new Error(
        `release-binary-native-fixture.json: ${fileStem} does not list hosts the installed ${packageName} ships: ${unpromised.join(", ")}`,
      )
    }
  }
}

/** Stages exactly the promised addon, preferring the installed package over npm. */
export function stageNativePrebuild(
  entry: NativePrebuild,
  stageDir: string,
  staged: Set<string>,
  dependencies: {
    readonly resolvePackageDir?: (packageName: string) => string | undefined
    readonly runCommand?: typeof runCommand
  } = {},
): void {
  const payloadRelPath = nativePrebuildRelPath(entry)
  const localPackageDir = (dependencies.resolvePackageDir ?? resolveNativePackageDir)(entry.packageName)
  const localPrebuild = localPackageDir === undefined ? undefined : join(localPackageDir, payloadRelPath)
  if (localPrebuild !== undefined && existsSync(localPrebuild) && statSync(localPrebuild).isFile()) {
    stageSource({ from: localPrebuild, to: payloadRelPath, required: true }, stageDir, staged)
    return
  }
  const execute = dependencies.runCommand ?? runCommand
  const packageSpec = `${entry.packageName}@${entry.pin}`
  const packRoot = mkdtempSync(join(tmpdir(), "omo-native-pack-"))
  try {
    execute("npm", ["pack", packageSpec], packRoot)
    const tarball = readdirSync(packRoot).find((name) => name.endsWith(".tgz"))
    if (tarball === undefined) throw new Error(`npm pack produced no tarball for ${packageSpec}`)
    execute("tar", ["xzf", tarball], packRoot)
    const extracted = join(packRoot, "package", payloadRelPath)
    if (!existsSync(extracted) || !statSync(extracted).isFile()) {
      throw new Error(
        `missing required sidecar source: ${payloadRelPath}; ${packageSpec} ships no such file, but release-binary-native-fixture.json marks ${entry.fileStem} as available`,
      )
    }
    stageSource({ from: extracted, to: payloadRelPath, required: true }, stageDir, staged)
  } finally {
    rmSync(packRoot, { recursive: true, force: true })
  }
}

/** Stages the engine's sidecar files, with codemode's entry bundled into one file (omo#17921). */
export function stageEngineSidecars(stageDir: string, staged: Set<string>): void {
  for (const source of engineSidecarSources()) {
    const excluded = process.env.OMO_SIDECAR_EXCLUDE
    if (
      excluded &&
      (source.to.endsWith(`/node_modules/${excluded}`) || source.to.includes(`/node_modules/${excluded}/`))
    )
      continue
    stageSource(source, stageDir, staged)
  }
  runCommand("bun", ["run", "script/codemode-entry-bundle.ts", join(stageDir, CODEMODE_PAYLOAD_DIR)], repoRoot)
  staged.add(`${CODEMODE_PAYLOAD_DIR}/${CODEMODE_BUNDLE_REL_PATH}`)
}

/**
 * Stages the full sidecar parity set for `target` into `stageDir` and returns
 * the staged payload-relative paths.
 */
export function stageSidecarPayload(
  target: ReleaseBinaryTarget,
  stageDir: string,
  omoAiVersion: string,
  buildInfo?: OmoBuildInfo,
  desktopEngineSourceRoot?: string,
): string[] {
  assertNativeFixtureCoversShippedPrebuilds(nativeFixture)
  mkdirSync(stageDir, { recursive: true })
  const staged = new Set<string>()
  // The compiled desktop engine is a required input that only needs a stat and a copy: check it before the plugin
  // build (a full build-omo-native run with submodule fetches) so a missing payload fails closed at once (#9857).
  const desktopEngine = stageCompiledDesktopEngine(target.target, stageDir, desktopEngineSourceRoot)
  if (desktopEngine !== null) staged.add(desktopEngine)
  const keychainHelper = stageKeychainHelper(target.target, stageDir, desktopEngineSourceRoot)
  if (keychainHelper !== null) staged.add(keychainHelper)
  const trustHelper = stageCompiledEngineTrustHelper(target.target, stageDir, desktopEngineSourceRoot)
  if (trustHelper !== null) staged.add(trustHelper)
  const gitJobHelper = stageCompiledGitJobHelper(target.target, stageDir, desktopEngineSourceRoot)
  if (gitJobHelper !== null) staged.add(gitJobHelper)
  const memoryFileHelper = stageCompiledMemoryFileHelper(target.target, stageDir, desktopEngineSourceRoot)
  if (memoryFileHelper !== null) staged.add(memoryFileHelper)
  for (const relPath of stageBundledShell(target.target, stageDir)) staged.add(relPath)
  const releaseEngineBuild = releaseEngineBuildStamp(omoBinaryEngineStamp(buildInfo, senpiPackageDir))
  writeFileSync(
    join(stageDir, "package.json"),
    createStampedPackageJson(omoAiVersion, buildInfo, releaseEngineBuild),
    "utf8",
  )
  staged.add("package.json")
  const claudeCodePin = claudeCodePinFor(target.target, repoRoot)
  if (claudeCodePin !== undefined) {
    writeFileSync(join(stageDir, CLAUDE_CODE_PIN_REL_PATH), claudeCodePin, "utf8")
    staged.add(CLAUDE_CODE_PIN_REL_PATH)
  }
  stageEngineSidecars(stageDir, staged)
  stagePluginPayload(stageDir, staged)
  for (const entry of target.nativePrebuilds) stageNativePrebuild(entry, stageDir, staged)
  return [...staged].sort()
}

export interface BuildReleaseBinaryOptions {
  readonly omoVersion: string
  readonly omoAiVersion: string
  readonly outDir?: string
  readonly buildInfo?: OmoBuildInfo
}

export interface BuildReleaseBinaryResult {
  readonly target: string
  readonly binaryPath: string
  readonly sha256: string
  readonly size: number
  readonly manifest: RuntimeManifest
}

/** Builds one bare release binary with its sidecar parity set embedded. */
export async function buildReleaseBinary(
  target: ReleaseBinaryTarget,
  options: BuildReleaseBinaryOptions,
): Promise<BuildReleaseBinaryResult> {
  if (!existsSync(compileEntry)) {
    throw new Error(`compile entry is missing: ${compileEntry}`)
  }
  const outDir = options.outDir ?? join(repoRoot, ".omo", "release-binaries")
  const workRoot = mkdtempSync(join(tmpdir(), `omo-binary-${target.target}-`))
  try {
    const stagedRoot = join(workRoot, EMBEDDED_PAYLOAD_ROOT)
    mkdirSync(stagedRoot, { recursive: true })
    // Canonicalize the staging directory before it reaches bun: TMPDIR is a
    // symlinked path on macOS (/var/folders -> /private/var/folders) and the
    // handoff between the bundler and the compile step must agree on one
    // spelling. Basename is preserved, so embedded names stay
    // `${EMBEDDED_PAYLOAD_ROOT}/<relPath>`.
    const stageDir = realpathSync(stagedRoot)
    const engine = { buildInfo: options.buildInfo, senpiPackage: readSenpiPackageJson(senpiPackageDir) }
    const stamp = resolveEngineBuildStamp(engine)
    const engineDefines = compileDefinesForOmoBinary(engine)
    stageSidecarPayload(target, stageDir, options.omoAiVersion, options.buildInfo)

    const manifest = await buildRuntimeManifest(stageDir, {
      omoAiVersion: options.omoAiVersion,
      enginePin: target.enginePin,
      buildInfo: options.buildInfo,
      engineBuild: releaseEngineBuildStamp(stamp),
    })
    writeFileSync(
      join(stageDir, RUNTIME_MANIFEST_REL_PATH),
      runtimeManifestFileContent(manifest, target.target),
      "utf8",
    )

    mkdirSync(outDir, { recursive: true })
    // RULING-74: every runtime ships its declared capabilities beside it; the desktop bundles this file with the
    // runtime and its keychain helper, and the CLI hands off only to a runtime that declares the contract.
    writeFileSync(join(outDir, RUNTIME_CAPABILITIES_FILE), runtimeCapabilitiesText(), "utf8")
    const binaryPath = join(outDir, target.binaryName)

    // Probe BEFORE the expensive target compile: a bun that predates the
    // directory `--asset` flag (e.g. 1.3.14) ignores it silently and exits 0,
    // which would otherwise ship an asset-less binary. The probe runs the same
    // toolchain against the same stage, so it fails loud within seconds
    // instead of after a full cross-compile.
    const embedded = reportEmbeddedPayload(stageDir)
    const expected = collectStagedFiles(stageDir)
    const missing = expected.filter((relPath) => !embedded.relPaths.includes(relPath))
    if (missing.length > 0) {
      throw new Error(
        `embedded payload is incomplete for ${target.target}: ${missing.length} of ${expected.length} sidecar files were not embedded (first missing: ${missing[0]}). The bun on PATH likely predates directory --asset support - resolve a bun >= 1.4 and retry.`,
      )
    }

    // A binary that fails post-compile verification must not survive on disk.
    let compileOutput: string
    try {
      compileOutput = runCommandCaptured(
        "bun",
        [
          "build",
          "--compile",
          `--target=${target.bunTarget}`,
          ...RELEASE_COMPILE_ARGS,
          "--compile-autoload-package-json",
          "--no-compile-autoload-dotenv",
          "--no-compile-autoload-bunfig",
          `--asset=${stageDir}`,
          compileEntry,
          ...senpiWorkerCompileArgs(repoRoot),
          ...engineDefines,
          "--outfile",
          binaryPath,
        ],
        repoRoot,
      )
      assertEngineGraphBundled(compileOutput)
      assertBinarySizeBudget(target.target, binaryPath)
    } catch (error) {
      rmSync(binaryPath, { force: true })
      throw error
    }

    const size = statSync(binaryPath).size
    console.log(reportBinaryHeadroom(target.target, size))
    const sha256 = sha256OfFile(binaryPath)
    appendFileSync(join(outDir, "SHA256SUMS"), `${sha256}  ${target.binaryName}\n`, "utf8")
    return { target: target.target, binaryPath, sha256, size, manifest }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}

interface CliOptions {
  readonly targets: readonly ReleaseBinaryTarget[]
  readonly omoVersion: string
  readonly omoAiVersion: string
  readonly outDir: string | undefined
  readonly buildInfo: OmoBuildInfo | undefined
}

function parseBuildInfoValue(raw: string): OmoBuildInfo {
  const parsed = parseBuildInfo(JSON.parse(raw))
  if (parsed === undefined) throw new Error("--build-info is not a valid OmoBuildInfo payload")
  return parsed
}

function parseArgs(argv: readonly string[]): CliOptions {
  let targetName: string | undefined
  let omoVersion: string | undefined
  let omoAiVersion: string | undefined
  let outDir: string | undefined
  let buildInfo: OmoBuildInfo | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const value = argv[index + 1]
    if (argument === "--target") {
      if (value === undefined) throw new Error("--target requires a value")
      targetName = value
      index += 1
    } else if (argument === "--omo-version") {
      if (value === undefined) throw new Error("--omo-version requires a value")
      omoVersion = value
      index += 1
    } else if (argument === "--omo-ai-version") {
      if (value === undefined) throw new Error("--omo-ai-version requires a value")
      omoAiVersion = value
      index += 1
    } else if (argument === "--build-info") {
      if (value === undefined) throw new Error("--build-info requires a value")
      buildInfo = parseBuildInfoValue(value)
      index += 1
    } else if (argument === "--out-dir") {
      if (value === undefined) throw new Error("--out-dir requires a value")
      outDir = resolve(value)
      index += 1
    } else {
      throw new Error(`unknown argument: ${argument}`)
    }
  }
  if (omoVersion === undefined) throw new Error("--omo-version is required")
  if (omoAiVersion === undefined) throw new Error("--omo-ai-version is required")
  const targets =
    targetName === undefined
      ? RELEASE_BINARY_TARGETS
      : RELEASE_BINARY_TARGETS.filter((entry) => entry.target === targetName)
  if (targets.length === 0) throw new Error(`unknown target: ${targetName}`)
  return { targets, omoVersion, omoAiVersion, outDir, buildInfo }
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv)
  for (const target of options.targets) {
    const result = await buildReleaseBinary(target, {
      omoVersion: options.omoVersion,
      omoAiVersion: options.omoAiVersion,
      outDir: options.outDir,
      buildInfo: options.buildInfo,
    })
    console.log(
      `built ${result.target}: ${result.binaryPath} (${result.size} bytes, ${result.manifest.entries.length} embedded sidecar files)`,
    )
  }
  return 0
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
