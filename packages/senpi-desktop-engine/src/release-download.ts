import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

const RELEASE_BASE = "https://github.com/code-yeongyu/oh-my-openagent/releases/download"
const TIMEOUT_MS = 30_000

export type ReleaseDownloadFault = "unreachable" | "http-status" | "incomplete" | "wrong-checksum"

export class ReleaseDownloadError extends Error {
  readonly code: ReleaseDownloadFault

  constructor(code: ReleaseDownloadFault, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "ReleaseDownloadError"
    this.code = code
  }
}

export interface ReleaseAssetRequest {
  readonly version: string
  readonly asset: string
  readonly fetch?: typeof globalThis.fetch
  readonly signal?: AbortSignal
}

// The omo home (OMO_HOME, else ~/.omo; omo#17049), read here because the desktop package boundary admits no omo import.
export function omoHome(): string {
  const configured = process.env["OMO_HOME"]?.trim()
  return configured ? resolve(configured) : join(homedir(), ".omo")
}

/** The directory that holds one release's downloads for one host. */
export function releaseCacheDir(version: string, host: string, cacheDir?: string): string {
  return join(cacheDir ?? join(omoHome(), "cache", "senpi-desktop-engine"), version, host)
}

export function isReleaseVersion(version: string): boolean {
  return /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The whole asset, not yet checked against its checksum. */
export async function fetchReleaseAsset(request: ReleaseAssetRequest): Promise<Buffer> {
  const { version, asset, signal } = request
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const response = await (request.fetch ?? globalThis.fetch)(`${RELEASE_BASE}/v${version}/${asset}`, {
    signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
  }).catch((error: unknown) => {
    throw new ReleaseDownloadError("unreachable", `${asset}: could not be reached: ${reason(error)}`, { cause: error })
  })
  if (!response.ok) throw new ReleaseDownloadError("http-status", `${asset}: HTTP ${response.status}`)
  const bytes = Buffer.from(
    await response.arrayBuffer().catch((error: unknown) => {
      throw new ReleaseDownloadError("incomplete", `${asset}: the download was cut off: ${reason(error)}`, {
        cause: error,
      })
    }),
  )
  const length = response.headers.get("content-encoding") === null ? response.headers.get("content-length") : null
  if (length !== null && Number(length) !== bytes.length) {
    const message = `${asset}: the download was cut off after ${bytes.length} of ${length} bytes`
    throw new ReleaseDownloadError("incomplete", message)
  }
  return bytes
}

export function checkSha256(asset: string, bytes: Uint8Array, expected: string): void {
  if (sha256(bytes) !== expected.toLowerCase()) {
    throw new ReleaseDownloadError("wrong-checksum", `SHA-256 mismatch for ${asset}`)
  }
}

export interface CachedGeneration {
  readonly dir: string
  /** The checksum of the asset it was made from. */
  readonly sha256: string
}

/** What earlier downloads placed. An interrupted one has another name and is never among them. */
export function cachedGenerations(hostDir: string): readonly CachedGeneration[] {
  if (!existsSync(hostDir)) return []
  return readdirSync(hostDir).flatMap((entry) => {
    const digest = /^([0-9a-f]{64})-[0-9a-f-]{36}$/.exec(entry)?.[1]
    return digest === undefined ? [] : [{ dir: join(hostDir, entry), sha256: digest }]
  })
}

/**
 * Fills a directory of its own and moves it into place in one step, so that another process sees all of it or nothing.
 * Two processes that place the same asset get one directory each.
 */
export function placeGeneration(hostDir: string, digest: string, fill: (stagingDir: string) => void): string {
  mkdirSync(hostDir, { recursive: true })
  const stagingDir = mkdtempSync(join(hostDir, ".download-"))
  const generation = join(hostDir, `${digest}-${randomUUID()}`)
  try {
    fill(stagingDir)
    renameSync(stagingDir, generation)
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
  return generation
}
