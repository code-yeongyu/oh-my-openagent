import { homedir } from "node:os"
import { join, resolve } from "node:path"

/**
 * Swarm layout under <base>/.omo/swarm/<id>/. Guards mirror the
 * team-core contained-path rules and the OmO-home refusal: when the
 * project directory is $HOME, <project>/.omo IS the OmO home, so
 * project-scoped swarm state must never be written there implicitly.
 */
export function assertUsableProjectRoot(projectRoot: string): string {
  const resolved = resolve(projectRoot)
  if (resolved === resolve(homedir())) {
    throw new Error("refusing to create swarm state: project directory is $HOME, where .omo is the OmO home directory")
  }
  return resolved
}

export function assertSafeSegment(segment: string, label: string): void {
  if (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("\0")
  ) {
    throw new Error(`unsafe ${label}: ${JSON.stringify(segment)}`)
  }
}

export function swarmRootDir(args: { readonly projectRoot: string; readonly swarmId: string; readonly baseDir?: string | null }): string {
  assertSafeSegment(args.swarmId, "swarmId")
  if (args.baseDir) {
    return join(resolve(args.baseDir), "swarm", args.swarmId)
  }
  assertUsableProjectRoot(args.projectRoot)
  return join(resolve(args.projectRoot), ".omo", "swarm", args.swarmId)
}

export function containedDrivePath(driveRoot: string, path: string): string {
  if (path.length === 0 || path.includes("\0")) throw new Error(`unsafe drive path: ${JSON.stringify(path)}`)
  const segments = path.split("/")
  for (const segment of segments) assertSafeSegment(segment, "drive path segment")
  return join(driveRoot, ...segments)
}
