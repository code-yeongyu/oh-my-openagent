// Which release binaries embed omo-computer-engine and its helpers, and where each file comes from and goes.
// computer-engine-build.ts compiles them; build-omo-binary.ts embeds what stageCompiledComputerEngine stages.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { stageComputerEngine } from "../packages/omo-computer-engine/scripts/stage"
import { computerEngineFiles, computerEnginePayloadDir } from "../packages/omo-computer-engine/src/layout"
import {
  computerEngineArchive,
  type ComputerEnginePins,
  unpackComputerEngine,
} from "../packages/omo-computer-engine/src/release-archive"
import {
  COMPUTER_ENGINE_RELEASE_HOSTS,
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

/** What an npm install of this release may download, read from the archives themselves. */
export function pinComputerEngines(release: string, archivesDir: string): ComputerEnginePins {
  const hosts = COMPUTER_ENGINE_RELEASE_HOSTS.map((host) => {
    const unpacked = mkdtempSync(join(tmpdir(), "omo-computer-engine-pin-"))
    try {
      const archive = readFileSync(join(archivesDir, computerEngineArchive(host)))
      return [host, unpackComputerEngine(host, archive, unpacked)]
    } finally {
      rmSync(unpacked, { recursive: true, force: true })
    }
  })
  return { release, hosts: Object.fromEntries(hosts) }
}

const USAGE = `usage: bun script/computer-engine-release.ts
  adopt <darwin platform> <assets>  put the signed files of a release where the platform's binary takes them
  pin <version> <archives> <file>   write the checksums an npm install checks its download against`

function main([operation, from, to, out]: readonly string[]): void {
  const host = operation === "adopt" && from !== undefined ? computerEngineHost(from) : null
  if (host !== null && to !== undefined && out === undefined) {
    stageComputerEngine(host, join(to, computerEngineAssetDir(host)), computerEngineBuildDir(host))
  } else if (operation === "pin" && from !== undefined && to !== undefined && out !== undefined) {
    writeFileSync(out, `${JSON.stringify(pinComputerEngines(from, to), null, 2)}\n`)
  } else {
    console.error(USAGE)
    process.exitCode = 2
  }
}

if (import.meta.main) main(process.argv.slice(2))
