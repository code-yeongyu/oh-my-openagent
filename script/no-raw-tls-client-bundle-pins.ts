import type { AllowlistEntry, RawTlsHit } from "./no-raw-tls-client"

// A first-party bundle inlines source the allowlist already pins, under names the minifier picks again on every
// build. Its hits are therefore matched by kind (the scanner's hit id) against the source entries that list the bundle,
// never by the minified text: the bundle must hold exactly as many hits of each kind as those entries count.
export type SourcePinKinds = ReadonlyMap<AllowlistEntry, string>

export type BundleVerdict = { readonly offenders: string[]; readonly stale: string[] }

export function evaluateBundlePins(
  bundle: string,
  hits: readonly RawTlsHit[],
  entries: readonly AllowlistEntry[],
  kinds: SourcePinKinds,
): BundleVerdict {
  const expected = new Map<string, { count: number; sources: string[] }>()
  for (const entry of entries) {
    const kind = kinds.get(entry)
    if (!entry.bundles?.includes(bundle) || kind === undefined) continue
    const slot = expected.get(kind) ?? { count: 0, sources: [] }
    slot.count += entry.count
    slot.sources.push(entry.file)
    expected.set(kind, slot)
  }
  const offenders: string[] = [],
    seen = new Map<string, number>()
  for (const hit of hits) {
    const used = (seen.get(hit.id) ?? 0) + 1
    seen.set(hit.id, used)
    if (used > (expected.get(hit.id)?.count ?? 0)) offenders.push(bundle + ":" + hit.line + "  " + hit.text)
  }
  const stale: string[] = []
  for (const [kind, { count, sources }] of expected) {
    const found = seen.get(kind) ?? 0
    if (found < count)
      stale.push(bundle + ": expected " + kind + " x" + count + " from " + sources.join(", ") + ", found x" + found)
  }
  return { offenders, stale }
}
