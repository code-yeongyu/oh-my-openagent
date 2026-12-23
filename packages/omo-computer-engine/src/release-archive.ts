import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { refuseInstallation } from "./installation.ts"
import { type ComputerEngineHost, computerEngineFiles, isComputerEngineHost } from "./layout.ts"

/** The file beside the npm package's launcher that says which archive of its release to trust. */
export const COMPUTER_ENGINE_PINS = "computer-engine.json"

export interface ComputerEnginePin {
  /** Of the release's archive for one host. */
  readonly sha256: string
  /** Of each file in it, so that what is already unpacked can be checked again without the archive. */
  readonly files: Readonly<Record<string, string>>
}

export interface ComputerEnginePins {
  /** The release that carries the archives. The npm version of a prerelease can differ from it. */
  readonly release: string
  readonly hosts: Readonly<Partial<Record<ComputerEngineHost, ComputerEnginePin>>>
}

/** The release asset with the signed files of one host. */
export function computerEngineArchive(host: ComputerEngineHost): string {
  return `omo-computer-engine-${host}.tar.gz`
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const isSha256 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)

export function parseComputerEnginePins(text: string): ComputerEnginePins {
  const parsed: unknown = JSON.parse(text)
  if (!isRecord(parsed) || !isRecord(parsed.hosts)) throw new Error(`${COMPUTER_ENGINE_PINS} is malformed`)
  const { release } = parsed
  if (typeof release !== "string" || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(release)) {
    throw new Error(`${COMPUTER_ENGINE_PINS} names no release`)
  }
  const hosts: Partial<Record<ComputerEngineHost, ComputerEnginePin>> = {}
  for (const [host, pin] of Object.entries(parsed.hosts)) {
    if (!isComputerEngineHost(host) || !isRecord(pin) || !isSha256(pin.sha256) || !isRecord(pin.files)) {
      throw new Error(`${COMPUTER_ENGINE_PINS} has a malformed entry: ${host}`)
    }
    const files: Record<string, string> = {}
    for (const file of computerEngineFiles(host)) {
      const digest = pin.files[file]
      if (!isSha256(digest)) throw new Error(`${COMPUTER_ENGINE_PINS} has no checksum of ${file} for ${host}`)
      files[file] = digest
    }
    hosts[host] = { sha256: pin.sha256, files }
  }
  return { release, hosts }
}

const digestOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

/** The sha256 of each file of the engine in `dir`. */
export function computerEngineChecksums(host: ComputerEngineHost, dir: string): ComputerEnginePin["files"] {
  return Object.fromEntries(computerEngineFiles(host).map((file) => [file, digestOf(readFileSync(join(dir, file)))]))
}

/** Unpacks the files of one host and says what each one is. The archive's own checksum is checked by the caller. */
export function unpackComputerEngine(host: ComputerEngineHost, archive: Buffer, dir: string): ComputerEnginePin {
  const files = computerEngineFiles(host)
  const tar = spawnSync("tar", ["-xzf", "-", "-C", dir, ...files], {
    input: archive,
    encoding: "utf8",
    windowsHide: true,
  })
  if (tar.error !== undefined) throw tar.error
  if (tar.status !== 0) throw new Error(`${computerEngineArchive(host)} could not be unpacked: ${tar.stderr.trim()}`)
  const refusal = refuseInstallation(dir, host)
  if (refusal !== undefined) throw new Error(refusal.message)
  return { sha256: digestOf(archive), files: computerEngineChecksums(host, dir) }
}

/** Whether `dir` holds exactly the pinned files, complete and ready to start. */
export function holdsPinnedEngine(host: ComputerEngineHost, dir: string, pin: ComputerEnginePin): boolean {
  if (refuseInstallation(dir, host) !== undefined) return false
  return Object.entries(computerEngineChecksums(host, dir)).every(([file, digest]) => digest === pin.files[file])
}
