import { isReleaseSchemaPath } from "./release-state-paths.mjs"

export type ReleaseWrittenSchemaInput = {
  readonly changedFiles: readonly string[]
  /** The same release predicate as the changelog gate: the marked release-state PR or a judged landing of it. */
  readonly isRelease: boolean
}

/** #13256: the committed config schemas describe the last release, and only the release stamp writes them. */
export function checkReleaseWrittenSchemas(input: ReleaseWrittenSchemaInput): {
  readonly pass: boolean
  readonly reason: string
} {
  const touched = input.changedFiles.filter(isReleaseSchemaPath)
  if (touched.length === 0) return { pass: true, reason: "no release-written schema changed" }
  if (input.isRelease) return { pass: true, reason: "the release stamp regenerated them" }
  return {
    pass: false,
    reason: `${touched.join(", ")}: only the release writes these files (#13256); drop them from this PR with \`git checkout origin/dev -- ${touched.join(" ")}\``,
  }
}
