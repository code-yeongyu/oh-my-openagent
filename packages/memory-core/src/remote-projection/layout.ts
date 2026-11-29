import { createHash } from "node:crypto"
import { posix } from "node:path"
import { z } from "zod"

import type { GitMemoryRepo } from "../git"
import { inScope, type MemoryScope } from "./scope"
import { ProjectionRefusal, readIfPresent, run, type ProjectionTarget } from "./target"

export const MANIFEST_FILE = "projection.json"
export const BASE_DIR = "base"
export const OUTBOX_DIR = "outbox"
export const OUTBOX_KEEP = ".keep"
export const README_FILE = "README.md"

export const PROJECTION_README = `# Memory projection

This directory is a read-only projection of part of an agent's memory.

- base/ holds the projected memory files. Read them; they are read-only.
- outbox/ is the only writable place. To change a memory file, write its full new
  content (YAML frontmatter with a description, then the body) to outbox/<same path>.
  To add one, write it to outbox/<new path> inside the projected scope.

The owner collects outbox/ and applies it to the memory as one patch; nothing here is
committed or pushed from this machine.
`

const manifestSchema = z.object({
  format: z.literal(1),
  identity: z.string().min(1),
  scope: z.object({ name: z.string().min(1), paths: z.array(z.string()) }),
  revision: z.string().min(1),
  files: z.record(z.string(), z.string()),
})
export type ProjectionManifest = z.infer<typeof manifestSchema>

export interface ProjectionLayout {
  readonly root: string
  readonly base: string
  readonly outbox: string
  readonly manifest: string
  /** Directories the default root created above itself, innermost first; empty for a caller-given root. */
  readonly parents: readonly string[]
}

export const sha256 = (content: string): string => createHash("sha256").update(content, "utf8").digest("hex")

const safeSegment = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, "_")

export async function resolveLayout(
  target: ProjectionTarget,
  identity: string,
  scope: MemoryScope,
  root: string | undefined,
): Promise<ProjectionLayout> {
  let dir = root
  let parents: string[] = []
  if (dir === undefined) {
    const home = (await run(target, ["printenv", "HOME"])).trim()
    if (!home.startsWith("/"))
      throw new ProjectionRefusal(
        "target_failed",
        `the target ${target.name} has no absolute HOME`,
        "pass root: an absolute directory on the target",
      )
    const projections = posix.join(home, ".omo", "memory-projection")
    parents = [posix.join(projections, safeSegment(identity)), projections]
    dir = posix.join(parents[0] ?? projections, scope.name)
  }
  return {
    root: dir,
    base: posix.join(dir, BASE_DIR),
    outbox: posix.join(dir, OUTBOX_DIR),
    manifest: posix.join(dir, MANIFEST_FILE),
    parents,
  }
}

export async function readManifest(
  target: ProjectionTarget,
  layout: ProjectionLayout,
  identity: string,
  scope: MemoryScope,
): Promise<ProjectionManifest | undefined> {
  const text = await readIfPresent(target, layout.manifest)
  if (text === undefined) return undefined
  let parsed: ProjectionManifest | undefined
  try {
    parsed = manifestSchema.parse(JSON.parse(text))
  } catch {
    parsed = undefined
  }
  if (parsed === undefined || parsed.identity !== identity || parsed.scope.name !== scope.name)
    throw new ProjectionRefusal(
      "other_projection",
      `${layout.root} on ${target.name} holds a projection of another identity or scope`,
      "pass a different root, or remove that projection with its own identity first",
    )
  return parsed
}

export interface HubSnapshot {
  readonly revision: string
  readonly contents: ReadonlyMap<string, string>
  readonly hashes: Readonly<Record<string, string>>
}

/** The hub's committed files in scope; a blob outside the scope is never read. */
export async function readHubScope(repo: GitMemoryRepo, scope: MemoryScope): Promise<HubSnapshot> {
  const revision = await repo.head()
  if (revision === null)
    throw new ProjectionRefusal("hub_empty", "the hub memory has no commit yet", "commit memory on the hub first")
  const blobs = (await repo.lsTreeBlobs(revision)).filter((blob) => inScope(scope, blob.path))
  const bodies = await repo.readBlobs(blobs.map((blob) => blob.oid))
  const contents = new Map<string, string>()
  const hashes: Record<string, string> = {}
  for (const blob of blobs) {
    const content = bodies.get(blob.oid) ?? ""
    contents.set(blob.path, content)
    hashes[blob.path] = sha256(content)
  }
  return { revision, contents, hashes }
}
