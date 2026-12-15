import type { ModelCapabilitiesSnapshot, ModelCapabilitiesSnapshotEntry } from "./model-capabilities"

export type ModelCapabilitiesSnapshotChanges = {
  added: string[]
  changed: string[]
  keptWithoutUpstream: string[]
}

function sameEntry(a: ModelCapabilitiesSnapshotEntry, b: ModelCapabilitiesSnapshotEntry): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Folds a fresh models.dev snapshot into the committed one (#10665): upstream entries are added or
 * replaced, and committed entries upstream does not carry (hand-scoped ids it has not published yet)
 * survive. The returned changes let the refresh skip a no-op write and list its diff for review.
 */
export function mergeModelCapabilitiesSnapshots(
  committed: ModelCapabilitiesSnapshot,
  upstream: ModelCapabilitiesSnapshot,
): { snapshot: ModelCapabilitiesSnapshot; changes: ModelCapabilitiesSnapshotChanges } {
  const changes: ModelCapabilitiesSnapshotChanges = { added: [], changed: [], keptWithoutUpstream: [] }
  const models: Record<string, ModelCapabilitiesSnapshotEntry> = {}

  for (const [id, entry] of Object.entries(committed.models)) {
    const fresh = upstream.models[id]
    if (fresh === undefined) changes.keptWithoutUpstream.push(id)
    else if (!sameEntry(entry, fresh)) changes.changed.push(id)
    models[id] = fresh ?? entry
  }
  const added = Object.entries(upstream.models)
    .filter(([id]) => !(id in committed.models))
    .sort(([a], [b]) => a.localeCompare(b))
  for (const [id, entry] of added) models[id] = entry
  changes.added = added.map(([id]) => id)
  changes.changed.sort()
  changes.keptWithoutUpstream.sort()

  return { snapshot: { ...upstream, models }, changes }
}
