import { execFileSync } from "node:child_process"
import { readFileSync, readlinkSync } from "node:fs"
import { basename, join } from "node:path"
import { processAlive } from "./background-setup.ts"

const readRecord = (path: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** The device service's program name on a platform (relayd plan.ts binaryName). */
const serviceImage = (platform: NodeJS.Platform): string =>
  platform === "win32" ? "omo-device-service.exe" : "omo-device-service"

const imageName = (path: string): string => basename(path.replaceAll("\\", "/")).toLowerCase()

/** The executable (or, on Windows, the image name) of a live process; undefined when it cannot be read. */
export type ImageOf = (pid: number, platform: NodeJS.Platform) => string | undefined

const imageOfPid: ImageOf = (pid, platform) => {
  try {
    if (platform === "linux") return readlinkSync(`/proc/${pid}/exe`)
    if (platform === "darwin") {
      const path = execFileSync("/bin/ps", ["-p", String(pid), "-o", "comm="], {
        encoding: "utf8",
        timeout: 2_000,
        windowsHide: true,
      }).trim()
      return path.startsWith("/") ? path : undefined
    }
    if (platform === "win32") {
      // The image name only (a path would need PowerShell): enough to tell relayd from a reused pid.
      const row = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        timeout: 2_000,
        windowsHide: true,
      }).trim()
      const image = /^"([^"]+)","(\d+)"/.exec(row)
      return image !== null && image[2] === String(pid) ? image[1] : undefined
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Whether relayd's own process holds the state dir (omo#15963): owner.info names a live pid whose image is the device
 * service. A pid the system reused for another program, one whose image cannot be read, or one that exited is not
 * relayd: the endpoint is stale, and a service that does not answer there may be installed over.
 */
export function deviceServiceOwnerRuns(
  stateDir: string,
  platform: NodeJS.Platform = process.platform,
  imageOf: ImageOf = imageOfPid,
  alive: (pid: number) => boolean = processAlive,
): boolean {
  const owner = readRecord(join(stateDir, "owner.info"))
  const pid = owner?.["pid"]
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || !alive(pid)) return false
  const image = imageOf(pid, platform)
  if (image === undefined || image.endsWith(" (deleted)")) return false
  const exe = owner?.["exe"]
  return imageName(image) === imageName(typeof exe === "string" && exe !== "" ? exe : serviceImage(platform))
}

