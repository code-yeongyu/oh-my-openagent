import { releaseStateTag } from "./release-pr-marker.ts"
import { RELEASE_VERSION_PATTERN } from "./release-latest-flag.ts"
import { git } from "./release-state-generation.ts"
import type { InventorySnapshot } from "./release-state-inventory.ts"

export type ViewSkewStale = {
  readonly kind: "stale"
  readonly reason: string
  readonly leaseKey: string
}

function localTags(): Set<string> {
  return new Set(git("for-each-ref", "--format=%(refname:short)", "refs/tags").trim().split("\n").filter(Boolean))
}

export function detectViewSkew(params: {
  readonly base: string
  readonly mirror: string
  readonly snapshot: InventorySnapshot
  readonly heads: ReadonlyMap<string, string>
}): ViewSkewStale | undefined {
  const { base, mirror, snapshot, heads } = params
  if (snapshot.devOid && snapshot.devOid !== base) {
    return {
      kind: "stale",
      reason: `dev ref view skew (local=${base}, remote=${snapshot.devOid})`,
      leaseKey: `skew:dev:${base}:${snapshot.devOid}`,
    }
  }
  if (snapshot.masterOid && snapshot.masterOid !== mirror) {
    return {
      kind: "stale",
      reason: `master ref view skew (local=${mirror}, remote=${snapshot.masterOid})`,
      leaseKey: `skew:master:${mirror}:${snapshot.masterOid}`,
    }
  }
  const tags = localTags()
  for (const tag of snapshot.published) {
    if (tag.startsWith("v") && RELEASE_VERSION_PATTERN.test(tag.slice(1)) && !tags.has(tag)) {
      return {
        kind: "stale",
        reason: `published tag ${tag} missing from local checkout`,
        leaseKey: `skew:tag:${base}:${tag}`,
      }
    }
  }
  for (const pr of snapshot.open) {
    const localHead = heads.get(pr.branch) ?? ""
    const markerTag = releaseStateTag(pr)
    if (markerTag !== null && pr.head !== localHead) {
      return {
        kind: "stale",
        reason: `PR #${pr.number} (${pr.branch}) head view skew (pr=${pr.head}, local=${localHead || "missing"})`,
        leaseKey: `skew:pr:${base}:${pr.branch}:${pr.head}:${localHead}`,
      }
    }
    const remoteRef = snapshot.refs.get(pr.branch)
    if (remoteRef !== undefined && remoteRef !== localHead) {
      return {
        kind: "stale",
        reason: `branch ${pr.branch} ref view skew (remote=${remoteRef}, local=${localHead || "missing"})`,
        leaseKey: `skew:ref:${base}:${pr.branch}:${remoteRef}:${localHead}`,
      }
    }
  }
  return undefined
}

export function retirementReason(params: {
  readonly tag: string
  readonly stamp: string
  readonly base: string
  readonly mirror: string
  readonly baseVersion: string
  readonly coverage: readonly (readonly [string, { readonly tag: string; readonly id: string }])[]
  readonly reverted: readonly (readonly [string, string])[]
}): string {
  const lines = [
    ...params.coverage.map(([path, { tag: coverTag, id }]) => `- \`${path}\` (\`${id}\`) in ${coverTag}`),
    ...params.reverted.map(([path, id]) => `- \`${path}\` (\`${id}\`) reverted on dev`),
  ].join("\n")
  return `Superseded by the published cuts on dev \`${params.base}\` (${params.baseVersion}). All fragments of ${params.tag} (\`${params.stamp}\`) match the replay byte for byte. The stamp is not an ancestor of master \`${params.mirror}\`, so no mirror ancestry is owed.\n\n${lines}`
}
