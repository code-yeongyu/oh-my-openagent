import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  CHECKSUMS,
  type DeviceServiceHost,
  deviceServiceAssetName,
  MANIFEST,
  parseChecksums,
  parseManifest,
  SIGNATURE,
} from "./release-assets.ts"
import {
  codeSignaturePasses,
  DEVICE_SERVICE_RELEASE_KEYS,
  releaseKeySetBytes,
  verifyReleaseSignature,
} from "./release-signature.ts"
import { compareVersions, isSemver } from "./version.ts"

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

const readOrUndefined = (path: string): Uint8Array | undefined => {
  try {
    return readFileSync(path)
  } catch {
    return undefined
  }
}

// The checks acquire ran before it renamed the release into place, run again over what is on disk now: the signature
// over checksums.txt under this build's keys, each file's sha256, the manifest naming the directory's version and, on
// macOS, the binary's code signature. A directory that fails any of them is not a release this omo trusts.
const verifiedAt = async (
  dir: string,
  version: string,
  host: DeviceServiceHost,
  keys: readonly Uint8Array[],
  verifyCodeSignature: (path: string) => boolean,
): Promise<boolean> => {
  const binaryName = deviceServiceAssetName(host)
  const [checksums, signature, manifestBytes, binary] = [CHECKSUMS, SIGNATURE, MANIFEST, binaryName].map((name) =>
    readOrUndefined(join(dir, name)),
  )
  if (checksums === undefined || signature === undefined || manifestBytes === undefined || binary === undefined)
    return false
  if (!(await verifyReleaseSignature(keys, signature, checksums)).ok) return false
  const digests = parseChecksums(checksums)
  if (digests?.get(MANIFEST) !== sha256(manifestBytes) || digests.get(binaryName) !== sha256(binary)) return false
  if (parseManifest(manifestBytes)?.version !== version) return false
  return !host.startsWith("darwin-") || verifyCodeSignature(join(dir, binaryName))
}

/**
 * The newest release under `<state dir>/bin` that is newer than `pinVersion` and still passes every check acquire ran
 * before installing it (omo#13114); undefined when there is none. A newer directory that does not verify (an unsigned
 * draft, a tampered binary, a staging leftover) is never one.
 */
export const newerInstalledRelease = async (options: {
  readonly stateDir: string
  readonly pinVersion: string
  readonly host: DeviceServiceHost
  readonly releaseKeys?: readonly string[]
  readonly verifyCodeSignature?: (path: string) => boolean
}): Promise<string | undefined> => {
  const keys = releaseKeySetBytes(options.releaseKeys ?? DEVICE_SERVICE_RELEASE_KEYS)
  if (keys === undefined) return undefined
  let names: string[]
  try {
    names = readdirSync(join(options.stateDir, "bin"))
  } catch {
    return undefined
  }
  const newer = names
    .filter((name) => isSemver(name) && compareVersions(name, options.pinVersion) > 0)
    .sort((a, b) => compareVersions(b, a))
  for (const version of newer)
    if (
      await verifiedAt(
        join(options.stateDir, "bin", version),
        version,
        options.host,
        keys,
        options.verifyCodeSignature ?? codeSignaturePasses,
      )
    )
      return version
  return undefined
}
