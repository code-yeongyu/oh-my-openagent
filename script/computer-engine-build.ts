// Compiles omo-computer-engine with its two macOS helpers, for the release, omob and CI. The engine starts the helpers
// from its own directory, so the three files stay together from the compiler to the installed package:
//   target/<rust target>/release/  ->  <assets>/computer-engine-<host>/  ->  native/prebuilds/<host>/
// The release's Mac runs this without node_modules, so nothing here may import a package by name.
// Signing is not done here: publish-platform.yml signs and notarizes the staged files.

import { spawnSync } from "node:child_process"
import { join } from "node:path"

import { stageComputerEngine } from "../packages/omo-computer-engine/scripts/stage"
import {
  COMPUTER_CAPTURE_HELPER,
  COMPUTER_ENGINE,
  COMPUTER_PRESENCE_HELPER,
  OLDEST_MACOS,
} from "../packages/omo-computer-engine/src/layout"

export const MACOS_BACKEND_CRATE = join("crates", "omo-computer-backend-macos")

/** The helpers of the macOS engine, each compiled from `native/<name>.m` in the backend's crate. */
export const MACOS_HELPERS = [
  {
    source: `native/${COMPUTER_PRESENCE_HELPER}.m`,
    name: COMPUTER_PRESENCE_HELPER,
    frameworks: ["AppKit", "QuartzCore"],
  },
  {
    source: `native/${COMPUTER_CAPTURE_HELPER}.m`,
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
] as const

/** The arguments of `clang` that compile one Objective-C program. */
export function clangArgs(source: string, frameworks: readonly string[], out: string): string[] {
  const link = frameworks.flatMap((name) => ["-framework", name])
  return ["-fobjc-arc", "-O2", "-Wall", `-mmacosx-version-min=${OLDEST_MACOS}.0`, ...link, source, "-o", out]
}

const HOSTS = {
  "darwin-arm64": { rustTarget: "aarch64-apple-darwin", clangArch: "arm64" },
  "darwin-x64": { rustTarget: "x86_64-apple-darwin", clangArch: "x86_64" },
} as const

/** The hosts whose release binaries ship the engine. */
export type ComputerEngineReleaseHost = keyof typeof HOSTS

export const COMPUTER_ENGINE_RELEASE_HOSTS = [
  "darwin-arm64",
  "darwin-x64",
] as const satisfies readonly ComputerEngineReleaseHost[]

export function isReleaseHost(host: string | null | undefined): host is ComputerEngineReleaseHost {
  return typeof host === "string" && Object.hasOwn(HOSTS, host)
}

/** Where a build leaves the three files, from the repository's root. */
export function computerEngineBuildDir(host: ComputerEngineReleaseHost): string {
  return join("target", HOSTS[host].rustTarget, "release")
}

/** Where they travel between the jobs of a release, inside the desktop-engine-<host> artifact. */
export function computerEngineAssetDir(host: ComputerEngineReleaseHost): string {
  return `computer-engine-${host}`
}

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
  const { rustTarget, clangArch } = HOSTS[host]
  // The deployment target of the release's other Rust engine; without it the x64 build links for macOS 10.12.
  const cargoEnv = { ...env, CARGO_TARGET_DIR: join(repoRoot, "target"), MACOSX_DEPLOYMENT_TARGET: "11.0" }
  run("cargo", ["build", "--release", "-p", COMPUTER_ENGINE, "--locked", "--target", rustTarget], repoRoot, cargoEnv)
  for (const { source, name, frameworks } of MACOS_HELPERS) {
    const out = join(computerEngineBuildDir(host), name)
    const args = clangArgs(join(MACOS_BACKEND_CRATE, source), frameworks, out)
    run("xcrun", ["clang", "-arch", clangArch, ...args], repoRoot, env)
  }
}

if (import.meta.main) {
  const [host, assets, extra] = process.argv.slice(2)
  if (!isReleaseHost(host) || extra !== undefined) {
    console.error("usage: bun script/computer-engine-build.ts <darwin-arm64|darwin-x64> [<assets directory>]")
    process.exitCode = 2
  } else {
    buildComputerEngine(host, process.cwd())
    if (assets !== undefined) {
      stageComputerEngine(host, computerEngineBuildDir(host), join(assets, computerEngineAssetDir(host)))
    }
  }
}
