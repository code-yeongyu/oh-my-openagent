/**
 * The release-state PR, recognised by what ONLY the release-state writer emits (#10709): the branch
 * `release/v<version>-source-state`, the title `release: v<version>` and a body that starts with
 * `Automated release-state PR for v<version>.`, all naming the same version. A `release/*` branch alone,
 * or the release account alone, is not enough.
 */
const TITLE = /^release: v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

export type ReleasePrFacts = { readonly branch: string; readonly title: string; readonly body: string }

export function isReleaseStatePr(facts: ReleasePrFacts): boolean {
  return releaseStateTag(facts) !== null
}

export function releaseStateTag(facts: ReleasePrFacts): string | null {
  const version = TITLE.exec(facts.title)?.[1]
  if (version === undefined || facts.branch !== `release/v${version}-source-state`) return null
  const tag = `v${version}`
  return facts.body.startsWith(`Automated release-state PR for ${tag}.`) ? tag : null
}
