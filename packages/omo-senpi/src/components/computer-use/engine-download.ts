import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

import {
  COMPUTER_ENGINE,
  COMPUTER_ENGINE_PINS,
  computerEngineArchive,
  type ComputerEngineHost,
  type ComputerEnginePins,
  holdsPinnedEngine,
  parseComputerEnginePins,
  unpackComputerEngine,
} from "@oh-my-opencode/omo-computer-engine"
import {
  cachedGenerations,
  checkSha256,
  fetchReleaseAsset,
  placeGeneration,
  releaseCacheDir,
} from "@oh-my-opencode/senpi-desktop-engine"

export interface FoundEngine {
  readonly path: string
  /** The omo release it belongs to. */
  readonly release?: string
  /** The checksums that release was published with, when the package names them. */
  readonly files?: Readonly<Record<string, string>>
}

/** An npm install whose engine nobody has used yet. */
export class ComputerEngineNotInstalled extends Error {
  readonly code = "engine_not_installed"

  constructor() {
    super("The computer engine is not installed yet.")
    this.name = "ComputerEngineNotInstalled"
  }
}

export interface EngineDownloadOptions {
  /** Refuses with `ComputerEngineNotInstalled` in place of a download. */
  readonly onlyInstalled?: boolean
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof globalThis.fetch
  readonly signal?: AbortSignal
  readonly cacheDir?: string
}

/** What the npm package this process was launched from says of its release, if it says anything. */
function releasePins(env: Readonly<Record<string, string | undefined>>): ComputerEnginePins | undefined {
  const launcher = env.OMO_BIN?.trim()
  if (!launcher) return undefined
  const file = join(dirname(launcher), COMPUTER_ENGINE_PINS)
  return existsSync(file) ? parseComputerEnginePins(readFileSync(file, "utf8")) : undefined
}

/**
 * The engine of an npm install, which is too large for the package itself: taken from the cache, or downloaded from the
 * package's own release on first use. Undefined when the package names none for `host`.
 */
export async function downloadedEngine(
  host: ComputerEngineHost,
  { env = process.env, fetch, signal, cacheDir, onlyInstalled = false }: EngineDownloadOptions,
): Promise<FoundEngine | undefined> {
  const pins = releasePins(env)
  const pin = pins?.hosts[host]
  if (pins === undefined || pin === undefined) return undefined
  const found = (dir: string) => ({ path: join(dir, COMPUTER_ENGINE), release: pins.release, files: pin.files })
  const hostDir = releaseCacheDir(pins.release, host, cacheDir)
  const cached = cachedGenerations(hostDir).find(
    ({ dir, sha256 }) => sha256 === pin.sha256 && holdsPinnedEngine(host, dir, pin),
  )
  if (cached !== undefined) return found(cached.dir)
  if (onlyInstalled) throw new ComputerEngineNotInstalled()
  const asset = computerEngineArchive(host)
  const archive = await fetchReleaseAsset({ version: pins.release, asset, fetch, signal })
  checkSha256(asset, archive, pin.sha256)
  return found(placeGeneration(hostDir, pin.sha256, (dir) => unpackComputerEngine(host, archive, dir)))
}
