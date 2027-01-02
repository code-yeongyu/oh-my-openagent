import { spawnSync } from "node:child_process"

const RELEASE_REQUIREMENT =
  'anchor apple generic and certificate leaf[subject.OU] = "523JNR86LZ" ' +
  "and certificate 1[field.1.2.840.113635.100.6.2.6] exists " +
  "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"

/** Whether omo's own Developer ID signed the file under this identifier. */
export function isSignedRelease(path: string, identifier: string): boolean {
  const requirement = `identifier "${identifier}" and ${RELEASE_REQUIREMENT}`
  const result = spawnSync("/usr/bin/codesign", ["--verify", "--strict", `-R=${requirement}`, path], {
    stdio: "ignore",
    timeout: 5000,
  })
  return result.error === undefined && result.status === 0
}

/** Local/ad-hoc builds must never replace the permission-bearing release executable. */
export function isDesktopEngineRelease(path: string): boolean {
  return isSignedRelease(path, "ai.sisyphuslabs.senpi-desktop-engine")
}
