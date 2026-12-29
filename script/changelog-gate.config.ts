/** The per-repo changelog-gate config: the only file that differs between repos. */
import { REGENERABLE_DEV_ARTIFACTS } from "./release-state-paths.mjs"

export const GATE_CONFIG = {
  releaseBranchPattern: /^release\//,
  // No releaseActors list: check-pr-changelog.ts identifies the release-state PR by publish.yml's marker on a
  // release branch in this repository, never by who opened it (#11704).
  // Unused here: check-pr-changelog.ts passes the shipped-surface classifier (changelog-shipping-policy.mjs) as
  // isUserFacing, which replaces the root rule for every verdict (#10841).
  userFacingRoots: [],
  // Exactly what publish.yml's release commit stages besides CHANGELOG.md and the fragments.
  releaseArtifacts: [
    /^package\.json$/,
    /^bun\.lock$/,
    /^packages\/[^/]+\/package\.json$/,
    /^packages\/omo-senpi\/plugin\/package\.json$/,
    // Legacy pinned stamps may refresh these already tracked paths. The release-state path gate rejects them for
    // post-cutover sources, and the shared inventory keeps this changelog exemption bounded to known outputs.
    ...REGENERABLE_DEV_ARTIFACTS.map(
      (path) =>
        new RegExp(
          `^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${path.endsWith("/") ? "" : "$"}`,
        ),
    ),
    /^packages\/omo-codex\/plugin\/(?:package\.json|package-lock\.json|\.codex-plugin\/plugin\.json)$/,
    /^packages\/omo-codex\/plugin\/components\/[^/]+\/(?:package\.json|hooks\/hooks\.json)$/,
    /^packages\/omo-codex\/plugin\/hooks\/[^/]+\.json$/,
    // The release stamp is the only writer of the committed config schemas (#13256).
    /^assets\/(?:omo|oh-my-opencode)\.schema\.json$/,
    // stamp-release-changelog.ts writes the fragments' log blocks into their logs in the release commit.
    /^packages\/[^/]+\/changes\.md$/,
  ],
} as const
