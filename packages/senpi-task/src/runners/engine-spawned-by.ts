/**
 * The first senpi release that accepts both the CLI `--spawned-by` flag and `open_session.spawnedBy`:
 * v2026.10.24-4, the first tag containing senpi#4205 (merge f1933306a0). No host capability names the
 * field, so both launch paths decide from the engine's version.
 */
export const SPAWNED_BY_MIN_ENGINE_VERSION = "2026.10.24-4"

// YYYY.MM.DD-N, optionally followed by +build metadata; a release without `-N` orders before `-1`.
const ENGINE_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-(\d+))?(?:\+.*)?$/

function versionFields(version: string): readonly number[] | undefined {
  const match = ENGINE_VERSION.exec(version)
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 0)]
}

/**
 * The first senpi release whose `before_provider_request` runner refuses a request a handler throws on instead of sending
 * it anyway: v2026.12.16-9, the first tag containing senpi#8465 (merge 1d057f51e9). A child on an older engine could
 * send a request outside `task.allowedProviders` (a compaction summary runs under its own controller), so it is not
 * started while the list is set (omo#16617).
 */
export const PROVIDER_REFUSAL_MIN_ENGINE_VERSION = "2026.12.16-9"

/**
 * Whether an engine reporting `version` accepts spawn ancestry. An absent or unparseable version
 * never does: an engine that cannot prove support must not receive a flag it may reject at boot.
 */
export function engineAcceptsSpawnedBy(version: string | undefined): boolean {
  return engineAtLeast(version, SPAWNED_BY_MIN_ENGINE_VERSION)
}

/** Whether the engine a child runs on refuses an unlisted provider request; an unproven version never does. */
export function engineRefusesProviderRequestsAt(version: string | undefined): boolean {
  return engineAtLeast(version, PROVIDER_REFUSAL_MIN_ENGINE_VERSION)
}

function engineAtLeast(version: string | undefined, release: string): boolean {
  const fields = version === undefined ? undefined : versionFields(version)
  const minimum = versionFields(release)
  if (fields === undefined || minimum === undefined) return false
  for (let index = 0; index < minimum.length; index += 1) {
    const field = fields[index] ?? 0
    const floor = minimum[index] ?? 0
    if (field !== floor) return field > floor
  }
  return true
}
