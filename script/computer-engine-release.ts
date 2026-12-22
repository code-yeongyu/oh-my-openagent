// Builds and stages omo-computer-engine with its two macOS helpers for the release, omob and CI. The engine starts the
// helpers from its own directory, so the three files stay together from the compiler to the installed package:
//   target/<rust target>/release/  ->  <assets>/computer-engine-<host>/  ->  native/prebuilds/<host>/
// Signing is not done here: publish-platform.yml signs and notarizes the staged files.

import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs"
import { join, resolve } from "node:path"

import {
  COMPUTER_CAPTURE_HELPER,
  COMPUTER_ENGINE,
  COMPUTER_PRESENCE_HELPER,
  type ComputerEngineFile,
  type ComputerEngineHost,
  computerEngineFiles,
  computerEnginePayloadDir,
  refuseInstallation,
} from "../packages/omo-computer-engine/src/index"
import { desktopEngineRustTarget, desktopEngineTarget } from "./release-desktop-engine-target"

export const MACOS_BACKEND_CRATE = join("crates", "omo-computer-backend-macos")

/** The macOS programs written in Objective-C, by their source in the backend's crate. */
export const MACOS_HELPERS = [
  { name: COMPUTER_PRESENCE_HELPER, frameworks: ["AppKit", "QuartzCore"] },
  {
    name: COMPUTER_CAPTURE_HELPER,
    frameworks: [
      "Foundation",
      "CoreGraphics",
      "CoreMedia",
      "CoreVideo",
      "ScreenCaptureKit",
      "CoreImage",
      "ImageIO",
      "UniformTypeIdentifiers",
      "AVFoundation",
    ],
  },
].map(({ name, frameworks }) => ({ source: join("native", `${name}.m`), name, frameworks }))

/** The arguments of `xcrun` that compile one of them. */
export function clangArgs(source: string, frameworks: readonly string[], out: string): string[] {
  const link = frameworks.flatMap((name) => ["-framework", name])
  return ["clang", "-fobjc-arc", "-O2", "-Wall", "-mmacosx-version-min=14.0", ...link, source, "-o", out]
}

const CLANG_ARCH = { "darwin-arm64": "arm64", "darwin-x64": "x86_64" } as const
export type ComputerEngineReleaseHost = keyof typeof CLANG_ARCH

function isReleaseHost(host: string | null | undefined): host is ComputerEngineReleaseHost {
  return host === "darwin-arm64" || host === "darwin-x64"
}

const buildDir = (host: ComputerEngineReleaseHost) => join("target", desktopEngineRustTarget(host), "release")
const assetDir = (host: ComputerEngineReleaseHost) => `computer-engine-${host}`

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): void {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} ended with ${result.status ?? result.signal}`)
  }
}

/** Compiles the three programs of `host` into the checkout's own target directory. */
export function buildComputerEngine(
  host: ComputerEngineReleaseHost,
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  // The deployment target of the release's other Rust engine; without it the x64 build links for macOS 10.12.
  run(
    "cargo",
    ["build", "--release", "-p", COMPUTER_ENGINE, "--locked", "--target", desktopEngineRustTarget(host)],
    repoRoot,
    { ...env, CARGO_TARGET_DIR: join(repoRoot, "target"), MACOSX_DEPLOYMENT_TARGET: "11.0" },
  )
  for (const { source, name, frameworks } of MACOS_HELPERS) {
    const [clang, ...args] = clangArgs(join(MACOS_BACKEND_CRATE, source), frameworks, join(buildDir(host), name))
    run("xcrun", [clang, "-arch", CLANG_ARCH[host], ...args], repoRoot, env)
  }
}

/** Copies one complete build. A file that is missing or was built for another system stops it, by name. */
export function stageComputerEngine(
  host: ComputerEngineHost,
  fromDir: string,
  toDir: string,
): readonly ComputerEngineFile[] {
  const files = computerEngineFiles(host)
  mkdirSync(toDir, { recursive: true })
  for (const file of files) {
    const source = join(fromDir, file)
    if (!existsSync(source)) throw new Error(`${file} is missing from the ${host} build: ${source}`)
    const destination = join(toDir, file)
    copyFileSync(source, destination)
    // A downloaded workflow artifact has lost its mode bits.
    chmodSync(destination, 0o755)
  }
  const refusal = refuseInstallation(toDir, host)
  if (refusal !== undefined) throw new Error(refusal.message)
  return files
}

export interface ComputerEngineTarget {
  readonly host: ComputerEngineReleaseHost
  /** The directory inside the downloaded desktop-engine-<host> artifact. */
  readonly assetDir: string
  readonly sourceDir: string
}

/** What a release binary ships: macOS only. Windows and Linux keep the previous engine alone. */
export function computerEngineTarget(target: string): ComputerEngineTarget | null {
  const { host } = desktopEngineTarget(target)
  return isReleaseHost(host) ? { host, assetDir: assetDir(host), sourceDir: buildDir(host) } : null
}

/** The payload paths a release binary has to embed. */
export function computerEnginePayload(target: string): readonly string[] {
  const entry = computerEngineTarget(target)
  if (entry === null) return []
  return computerEngineFiles(entry.host).map((file) => `${computerEnginePayloadDir(entry.host)}/${file}`)
}

export function stageCompiledComputerEngine(
  target: string,
  stageDir: string,
  sourceRoot: string = resolve(import.meta.dirname, ".."),
): readonly string[] {
  const entry = computerEngineTarget(target)
  if (entry === null) return []
  stageComputerEngine(
    entry.host,
    join(sourceRoot, entry.sourceDir),
    join(stageDir, computerEnginePayloadDir(entry.host)),
  )
  return computerEnginePayload(target)
}

const USAGE = `usage: bun script/computer-engine-release.ts
  build <host>               compile the engine and its helpers
  stage <host> <assets>      copy a build into <assets>/computer-engine-<host>
  adopt <platform> <assets>  copy the assets back to where the binary's build takes them`

function main([operation, name, assets]: readonly string[]): void {
  if (operation === "build" && isReleaseHost(name)) {
    buildComputerEngine(name, process.cwd())
  } else if (operation === "stage" && isReleaseHost(name) && assets !== undefined) {
    stageComputerEngine(name, buildDir(name), join(assets, assetDir(name)))
  } else if (operation === "adopt" && name !== undefined && assets !== undefined) {
    const entry = computerEngineTarget(name)
    if (entry !== null) stageComputerEngine(entry.host, join(assets, entry.assetDir), entry.sourceDir)
  } else {
    console.error(USAGE)
    process.exitCode = 2
  }
}

if (import.meta.main) main(process.argv.slice(2))
