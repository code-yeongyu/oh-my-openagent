# Release Process

This reference records release gates that are not covered by CI alone.

## Standard Release Gates

Before publishing a release, maintainers verify:

- The workflow calculates the release version, stamps package metadata on a release-state branch, opens and merges the release-state PR, then republishes from the prepared SHA.
- Targeted tests for changed code pass.
- `bun run typecheck` passes.
- User-facing documentation covers new public behavior.
- Known issues are documented before the release notes are finalized.

CI green is required for release readiness, but CI does not replace manual verification for bugs whose reproducer depends on timing, providers, models, or external OpenCode behavior.

The `/publish` command accepts `patch`, `minor`, `major`, or an explicit semantic version such as `5.0.0-beta.9`. Bump selectors preserve the stable release flow. Explicit versions are passed to the workflow's `version` input unchanged, so prerelease channels do not fall back to the latest stable package. The command records the workflow URL returned by the dispatch and monitors that exact run ID; a latest-run lookup is not release ownership.

For the `omo-ai` package (OmO Native), see the [omo-ai publishing runbook](./omo-ai-publishing.md): the version-derived channel (stable on `latest`, prereleases on `beta`), the Trusted Publisher merge gate, and the release checklist.

## Release a green commit while dev moves

Use `source_sha` when commits after a green `dev` revision should stay out of the release:

```bash
gh workflow run publish.yml --ref dev -f source_sha=<full-40-hex-sha> -f bump=patch
```

The pin must be an ancestor of `origin/dev` with a successful `ci.yml` **push** run at that exact SHA. The workflow stamps the version directly on the pin and merges the release-state PR into `dev`. It tags and publishes the stamp, not the merge commit, and refuses to tag it if its first parent is not the pin.

The publish gate reuses the pin's CI only if `release-state-paths.mjs --check-stamp` verifies the delta. Otherwise it requires successful CI at the stamp SHA. A tag whose workflow predates `source_sha` uses its existing exact-stamp CI gate. Leave `source_sha` empty for the ordinary release; it cannot be combined with `lazycodex_only` or the CI receipt waiver.

## The ci:platform-red refusal and its waiver

While a `ci:platform-red` issue is open (a macOS or Windows job failed on `dev`), both publish runs refuse unless the release is pinned through `source_sha` to a source older than every red the tracker records (`.github/scripts/platform-red-release-gate.sh`). Only close-when-green closes the tracker.

When the LEAD rules that a tracker's open reds do not block one release, for example because every failing test was already red with the same name on a commit before the release train, an admin or maintainer posts a waiver comment on that tracker and the release is dispatched with its URL (#15695):

````markdown
```platform-red-waiver
release_sha: <full 40-hex source_sha of this release>
base_run: https://github.com/code-yeongyu/oh-my-openagent/actions/runs/<id>
test: <failing test name, one line per test>
test: <...>
```
````

```bash
gh workflow run publish.yml --ref dev -f source_sha=<same 40-hex sha> -f bump=patch \
  -f platform_red_waiver='https://github.com/code-yeongyu/oh-my-openagent/issues/<tracker>#issuecomment-<id>'
```

The gate accepts the waiver only if all of these hold, and refuses the release otherwise:

- the dispatching actor and triggering actor hold admin or maintain (the tag-dispatched publish child runs as `github-actions[bot]` and re-checks everything else on the waiver its parent admitted);
- the comment is on an open `ci:platform-red` issue of this repository, by an admin or maintainer, at most 7 days old and never edited (`updated_at` equals `created_at`; to change a waiver, post a new comment);
- the comment holds exactly one closed `platform-red-waiver` block with only `release_sha`, `base_run` and `test` lines: one `release_sha` equal to the release source, one `base_run` URL of a run in this repository, and at least one `test`;
- the base run is real pre-release evidence: its conclusion is `failure` and its head commit is a strict ancestor of the release source. Otherwise the run fails with `waiver base_run not a pre-release red` and the reason in the log.

The waiver covers that one tracker for that one source. Any other open tracker still goes through the refusal above, a waiver needs a pinned `source_sha`, and it cannot be combined with an emergency release. The step summary records the tracker, comment URL, author, source SHA, base run and number of test names. The parent run's `record-platform-red-waiver` job, the only job with `issues: write`, then comments on the tracker with the release source, the publish run link, the base run and the waived test names. The comment carries a run-id marker, so a rerun does not post it twice, and the child run does not post. The publish child re-runs the gate with the same waiver, so a release source older than this waiver support cannot use it.

## Emergency release

Use it when the published release is broken for users and the fix is already merged to `dev`. It publishes **the last release tag plus the merged fix PRs**, so a red, flaky or moving `dev` does not hold it (#15779). Admin or maintain only.

```bash
bun script/emergency-release.ts --prs 15700 --reason "crash at start on Windows" --incident https://github.com/code-yeongyu/oh-my-openagent/issues/15699
# several PRs: --prs 15700,15701; another base: --base v5.1.88; an explicit version: --version 5.1.91
```

It checks the PRs, reason, incident and base locally, then runs the equivalent of:

```bash
gh workflow run publish.yml --repo code-yeongyu/oh-my-openagent --ref dev -f bump=patch \
  -f emergency_prs=15700 -f emergency_reason="crash at start on Windows" \
  -f emergency_incident=https://github.com/code-yeongyu/oh-my-openagent/issues/15699   # optional: -f emergency_base_tag=v5.1.88
```

What the run does:

1. `gate-reuse` admits it: the actor and triggering actor hold admin or maintain, the reason and incident are set, the base tag (default: npm `latest` of `omo-ai`) is published, and every PR is merged into `dev` with its merge commit on `dev`. It refuses `source_sha`, `ci_basis_receipt`, `platform_red_waiver`, `lazycodex_only` and operator darwin artifacts alongside. `pin-ci`, the `ci:platform-red` refusal and the CI wait do not run.
2. `prepare-release-state` builds the source on `hotfix/v<version>`: the base tag, each merge commit cherry-picked in merge order (`-m 1`), and the release tooling (`publish.yml`, `publish-platform.yml`, `installer-mirror.yml`, `.github/scripts/`, `script/release-*`) from the dispatch commit, all through `script/release-emergency.mjs`. A conflict only in files the stamp regenerates (committed bundles, lockfiles) takes the pick's side; the stamp rebuilds them. The workflow's own stamp procedure stamps it, gitleaks scans `base..HEAD`, and the stamp is pushed. No release-state PR is opened and nothing waits for `dev` before the publish.
3. The tagged child repeats the admission and proves its tree is exactly the base, the picks, the release tooling and a release stamp (`release-emergency.mjs check-delta`). Then `publish-platform` (builds, per-platform smoke, signing and notarization), `publish-main`, `publish-wrapper`, the GitHub release, `registry-wait`, `post-publish-verify` and the installer mirror run as for every release.
4. After the release, without gating it: `emergency-land` lands the stamp on `dev` as the release-state PR (the same landing a pinned release uses) and arms auto-merge, and `emergency-verify` runs the full `ci.yml` matrix on `hotfix/v<version>`. Either one files an issue when it fails.

A pick that does not apply stops the run before anything is pushed. Then add the merged PRs the fix builds on to `emergency_prs`, or release a green `dev` commit through `source_sha` (above). A fix that needs a new senpi version ships by picking its merged pin PR along with it.

## Resuming a Failed Publish

For a transient failure, retry only the failed jobs and their dependencies:

```bash
gh run rerun --failed <run-id>
```

A rerun keeps the original workflow revision, dispatch SHA, and inputs. Use a fresh dispatch instead when the correction must change any of those values, such as a workflow or source fix merged after the failed run, an incorrect version or bump, or different `skip_platform` or `publish_lazycodex` inputs. Keep the exact run ID returned by each dispatch; do not infer ownership from whichever publish run is newest. Before a release-state commit or tag exists, a fresh dispatch is also the clean recovery when replacing the failed attempt because no durable release identity exists yet. Do not pass `prepared_release_sha`; that input is internal to the workflow's second dispatch.

For example, a new explicit-version attempt is dispatched from `dev` with all intended public inputs:

```bash
gh workflow run publish.yml --ref dev \
  -f bump=patch \
  -f version=<version> \
  -f skip_platform=false \
  -f publish_lazycodex=true
```

A failure before release state exists may still be rerun when it is purely transient and the original SHA and inputs remain correct. Once the workflow has created a `release: v<version>` commit, a `v<version>` tag, or any npm publication, resume the existing attempt rather than starting another one. The existing run is safe to resume because `publish.yml` has these explicit idempotency guards:

- `prepare-release-state` / `Prepare and merge release state before publishing` returns the SHA from an existing `refs/tags/v${VERSION}` tag, or reuses an existing `release: v${VERSION}` commit on the base branch, before attempting to stamp another release. The stamp step (`script/stamp-release-changelog.ts`) assembles every `changes/unreleased/<pr>.md` fragment into the released CHANGELOG section and deletes the consumed fragments in the same release commit (#9961).
- `dispatch-provenance-safe-publish` / `Tag prepared source and dispatch provenance-safe publish` reuses an existing tag only when it resolves to the prepared release SHA. It fails closed when the tag points to any other SHA.
- `publish-platform` delegates platform publication to `publish-platform.yml`, whose `Check if already published` steps probe both platform package families and skip versions already present in npm.
- `publish-main` / `Check if already published`, `Check if oh-my-openagent already published`, and `Check if lazycodex-ai already published` probe npm and gate each corresponding publish step with the probe's `skip` output.
- `release-metadata` / `Calculate omo-ai metadata` exposes `already_published`; `publish-main` gates the omo-ai build and `Publish omo-ai` step when that immutable version already exists.
- `release` / `Sync LazyCodex Codex marketplace` checks the staged marketplace payload with `git diff --cached --quiet` and does not commit or push when it is unchanged. `Create LazyCodex GitHub release` and `Create GitHub release` likewise view an existing release before creating one.

The workflow uses two dispatches. The first run has an empty `prepared_release_sha`; it runs the gates, prepares or reuses release state, creates or validates the tag, and dispatches a second run from that tag. The second run carries the exact prepared SHA in `prepared_release_sha`; only this run can execute `publish-platform`, `publish-main`, and `release`.

The release-binary asset lane (compiled `omo` binaries attached to the GitHub release) is idempotent across reruns. Its build steps run unconditionally with respect to the npm already-published skips - they are gated only by a release-asset existence probe - so a rerun rebuilds the binaries even when npm publication is skipped. The release job uploads with `gh release upload --clobber`, then re-downloads every asset and re-verifies its SHA256 before declaring success, and it fails the release job unless exactly 13 assets (12 binaries plus `SHA256SUMS`) verify. Because that verification is unconditional, `skip_platform=true` is valid only for a rerun whose earlier attempt already uploaded the assets; a `skip_platform=true` run with no prior assets fails closed instead of shipping an assetless release.

Rerun the run that owns the failed work:

- If preparation, tagging, or the provenance-safe follow-up dispatch failed, rerun the first run's ID.
- If a platform package, wrapper package, omo-ai publication, marketplace sync, or GitHub release failed, rerun the second, prepared-SHA run's ID. Rerunning the first run would target the dispatcher, not the failed publishing jobs.

Never hand-publish an npm package or hand-create or move a release tag to work around a failed run. Never use `--admin`, disable required checks, or otherwise bypass a red check. Fix the failed gate, then use the appropriate rerun or fresh dispatch path above.

## Post-Fix Repro Verification

Race-condition and concurrency fixes must include reporter-verified repro confirmation before the originating issue is closed. CI green is necessary but not sufficient for this class of fix.

### Checklist

- [ ] Original issue reporter (or maintainer if reporter unavailable) re-runs the documented reproducer against the fix commit.
- [ ] Re-run result documented in the issue thread as "Repro retested: PASS/FAIL on commit <SHA>".
- [ ] If repro is environmental (specific OS, model, provider), repro is attempted in matching environment.
- [ ] If repro cannot be obtained, this is explicitly noted in the issue close comment AND recorded in release notes as "Fix unverified end-to-end".

### Rationale

Race-condition fixes that pass CI but were never retested against the original reproducer have historically regressed in production. Issues #4006, #3996, #3962 are recent examples where reporter confirmation was sparse. Issue #4012 (the prompt-async-gate motivating bug) had detailed reporter analysis that drove the eventual fix, and that level of post-fix verification should be the norm for this class.
