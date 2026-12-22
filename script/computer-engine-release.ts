// Which release binaries embed omo-computer-engine and its helpers, and where each file comes from and goes.
// computer-engine-build.ts compiles them; build-omo-binary.ts embeds what stageCompiledComputerEngine stages.

import { join, resolve } from "node:path"

import { stageComputerEngine } from "../packages/omo-computer-engine/scripts/stage"
import { computerEngineFiles, computerEnginePayloadDir } from "../packages/omo-computer-engine/src/layout"
import {
  type ComputerEngineReleaseHost,
  computerEngineAssetDir,
  computerEngineBuildDir,
  isReleaseHost,
} from "./computer-engine-build"
import { desktopEngineTarget } from "./release-desktop-engine-target"

/** macOS only. The binaries of Windows and Linux carry the previous engine alone. */
export function computerEngineHost(target: string): ComputerEngineReleaseHost | null {
  const { host } = desktopEngineTarget(target)
  return isReleaseHost(host) ? host : null
}

/** The payload paths the binary of `target` has to embed. */
export function computerEnginePayload(target: string): readonly string[] {
  const host = computerEngineHost(target)
  if (host === null) return []
  return computerEngineFiles(host).map((file) => `${computerEnginePayloadDir(host)}/${file}`)
}

export function stageCompiledComputerEngine(
  target: string,
  stageDir: string,
  sourceRoot: string = resolve(import.meta.dirname, ".."),
): readonly string[] {
  const host = computerEngineHost(target)
  if (host !== null) {
    const payloadDir = join(stageDir, computerEnginePayloadDir(host))
    stageComputerEngine(host, join(sourceRoot, computerEngineBuildDir(host)), payloadDir)
  }
  return computerEnginePayload(target)
}

if (import.meta.main) {
  const [target, assets, extra] = process.argv.slice(2)
  const host = target === undefined ? null : computerEngineHost(target)
  if (host === null || assets === undefined || extra !== undefined) {
    console.error("usage: bun script/computer-engine-release.ts <darwin platform> <assets directory>")
    console.error("Puts the signed files of a release where the build of the platform's binary takes them.")
    process.exitCode = 2
  } else {
    stageComputerEngine(host, join(assets, computerEngineAssetDir(host)), computerEngineBuildDir(host))
  }
}
