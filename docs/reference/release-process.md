# Release Process

This reference records release gates that are not covered by CI alone.

## Standard Release Gates

Before publishing a release, maintainers verify:

- The workflow calculates the release version, stamps package metadata on the pinned source, publishes the stamp as `release/v<version>`, tags it there and republishes from that prepared SHA. Nothing on this path reads, merges into or waits on `dev` (#14818).
- Targeted tests for changed code pass.
- `bun run typecheck` passes.
- User-facing documentation covers new public behavior.
- The shipped MCP seed catalogs (`context7`, `grep_app`) match the live servers, or the servers did not return a usable, complete 200 tool list: `release-metadata` runs `bun script/check-mcp-seed-catalogs.ts --source <source sha>` (with `--warn-only` for an emergency release, a LazyCodex-only release, and the tagged child of any release: the tag is out by then, and its parent has checked). A confirmed 200 list difference stops an ordinary release before the tag and only warns in those runs; 429, timeouts, network errors, 5xx, an empty list and an unconfirmed paginated list warn and pass in every release. Refresh the shipped lists by hand with `bun script/refresh-mcp-seed-catalogs.ts`.
- Known issues are documented before the release notes are finalized.

CI green is required for release readiness, but CI does not replace manual verification for bugs whose reproducer depends on timing, providers, models, or external OpenCode behavior.

The `/publish` command accepts `patch`, `minor`, `major`, or an explicit semantic version such as `5.0.0-beta.9`. Bump selectors preserve the stable release flow. Explicit versions are passed to the workflow's `version` input unchanged, so prerelease channels do not fall back to the latest stable package. The command records the workflow URL returned by the dispatch and monitors that exact run ID; a latest-run lookup is not release ownership.

For the `omo-ai` package (OmO Native), see the [omo-ai publishing runbook](./omo-ai-publishing.md): the version-derived channel (stable on `latest`, prereleases on `beta`), the Trusted Publisher merge gate, and the release checklist.

## Releasing a green commit

Every release is pinned: `source_sha` is required, LazyCodex-only releases included (they publish the pin itself, unstamped); only the emergency route takes none. The pin is proven by a completed full `ci.yml` run at that exact commit, which `pin-ci` dispatches; no release proves its platforms through another commit's dev push run (#16412).

```bash
gh workflow run publish.yml --ref dev -f source_sha=<full-40-hex-sha> -f bump=patch
```

The pin must be an ancestor of `origin/dev`, contain `origin/master`, and have green CI at that exact SHA. Before writing anything, the parent also runs the pin's own admission helper as the tagged child will; a pin older than #16566 (whose child requires the stamp on `dev`) is refused there with nothing written. The workflow stamps the version on the pin, reproduces the stamp's bytes, publishes the stamp as `release/v<version>` (create-only), tags it, and dispatches the tagged child that publishes. The child admits the stamp because its first parent is the pin; the stamp never has to reach `dev`. A merge to `dev` during the run therefore cannot change or stop it.

After publication, `land-release-state` wakes `refresh-release-state.yml` on `dev`. A push to `dev` and a promotion to stable wake the same workflow. Publication does not wait for the landing. The next **stable** pin must contain the tag mirrored to `master`; a beta can proceed while that ancestry is missing.

`dry_run=true` stops before any branch, tag, CI dispatch or pull request, after reproducing the stamp and rebuilding its `dev` landing. `pin-ci` reuses a finished green release-ci run or leaves the gate to the pin's own `dev` push run. A tagged child (`prepared_release_sha`) refuses `dry_run`.

The publish gate reuses the pin's CI only if `release-state-paths.mjs --check-stamp` verifies the delta; otherwise it requires successful CI at the stamp SHA.

### Recovering a stalled landing

If a landing did not open or stopped moving, inspect **Refresh release-state landing**. Fix the reported cause, then request a fresh reconciliation:

```bash
gh workflow run refresh-release-state.yml --ref dev
```

Do not merge the tag or edit `CHANGELOG.md` or package logs by hand. The workflow reads published releases and the current Git graph on every run. It can recover a missing PR, so the order of wake-ups does not matter. It prioritizes the missing `master` ancestor and arms only one `release/v<version>-source-state` PR at a time. A moved branch lease causes a new plan, not an unconditional force push.

The landing has two parents: `dev` and the published stamp. It replays intervening cuts in their landing order and compares the original fragment bytes and rendered logs. Only unconsumed fragments from this cut are added. A newer release rebuilds versioned artifacts on `dev` but keeps its published schemas. An older release never rolls back versions, bundles, locks or schemas. If every fragment is already accounted for, it lands the missing mirror ancestry with exactly the `dev` tree, or closes a superseded non-mirror PR with the per-fragment proof.

If the workflow warns that it left an older PR untouched, inspect that PR separately. Its tag is not in the history of `master` and none of its cut fragments are pending, but the workflow could not prove it was safe to close. The warning does not block an independent mirror landing. An unexplained change to a required stamp or a pending fragment still stops the workflow.

## Beta channel and promotion

A green `ci.yml` push run on `dev` wakes the beta selector. The selector and the 15-minute sweep share one pending slot, separate from the release queue. Both select the **current** `dev` head if its own push CI is green, even when an older run finished last. They skip a commit that already has a `beta-release` status, is included in the latest stable release, or has no changelog fragments. If any release is in flight, including a pending stable release, the next sweep checks again. If the head moves or its CI stops being green before dispatch, the new head must pass all checks itself.

The selector dispatches `publish.yml` with `channel=beta` and the checked `source_sha`. Stable and beta builds still share the release lock on the same ref. A beta runs its own pinned CI and publishes the next unused `X.Y.Z` on each package’s `beta` dist-tag. It takes no Latest badge and does not move `master`. Check the `beta-release` status on the selected commit for the result, not the trigger’s green check. A red beta opens one `Beta publish is red` issue, and the next green beta closes it.

Promote a beta to stable with one dispatch; nothing is rebuilt:

```bash
gh workflow run publish.yml --ref dev -f promote_version=X.Y.Z
```

`promote` moves every package's `latest` tag to `X.Y.Z` with `npm-dist-tag-move.sh` (admin or maintain only), which reads every moved tag back. `promote-installer` then moves the installer `latest` channel, and `promote-finish` takes the pre-release mark and the beta notice off `vX.Y.Z` in the same edit that gives it the Latest badge, mirrors it to `master` and dispatches its announcement.

Until then a beta is a GitHub pre-release whose first line says so (#18025). Its version number stays the plain `X.Y.Z`, because the promoted build is the tested build itself.

The tag moves use npm trusted publishing: each package except `omo-ai` has **Allow npm dist-tag** enabled for `publish.yml` on npmjs.com, and `NODE_AUTH_TOKEN` is only the fallback. npm plans to expire tokens like that one on 2027-02-28. `npm-dist-tag-rollback.yml` and `npm-deprecate-version.yml` still need the token.

While npm holds `omo-ai` (#17310), add `-f skip_omo_ai=true`: the promotion leaves every `omo-ai` tag alone and moves everything else. Without it the promotion refuses, because `omo-ai` is not published at that version. Betas move the installer `beta` channel with or without the flag.

## Platform validation

Pull requests run Linux only unless they touch platform-sensitive code (#16456); every push to `dev` runs the full matrix (Linux, macOS, Windows). A pinned release (`source_sha`) dispatches its own full-matrix `ci.yml` run on the pin and judges only that run (or a green push run at the pin) against the release proof contract. There is no waiver: a red push run means fixing or reverting the change on `dev`, then releasing a green commit.

### Darwin release binaries

The hosted macOS builds use Xcode 26.6 for the helpers and desktop engines. Hosted Ubuntu builds the three Darwin CLI targets. Build jobs have read access to the source and cannot request an OIDC token. A separate signing job checks the three engine archives against `bun.lock` and signs the native addons for both architectures. The CLI build checks the signed archive digest and each signature, then compares the staged files with the signed copies. The macOS smoke job checks every Mach-O in each unpacked runtime against the Developer ID team.

The hosted `attest-darwin` job checks the unsigned programs and signed downloads against SHA-256 digests supplied directly by their build and signing jobs. It attests both sets before Darwin publication. Only signing jobs receive Apple credentials. They cannot request OIDC tokens. If attestation fails, use **Re-run failed jobs** while the artifacts are retained. Successful builds and signatures can be reused. Operator-supplied and previously released files receive no new build attestation.

To verify a download, set `RELEASE_SHA` to the full, independently reviewed commit of the release tag and run this command from the download directory. For a rehearsal, use the dispatch commit instead.

```bash
gh attestation verify ./omo-darwin-arm64 \
  --repo code-yeongyu/oh-my-openagent \
  --signer-workflow code-yeongyu/oh-my-openagent/.github/workflows/publish-platform.yml \
  --signer-digest "${RELEASE_SHA:?Set RELEASE_SHA to the reviewed commit}" \
  --source-digest "$RELEASE_SHA" \
  --deny-self-hosted-runners
```

`--deny-self-hosted-runners` checks only the machine that ran `attest-darwin`. It cannot tell you where the program was built or signed. Inspect `runs-on` for the build and signing jobs in `.github/workflows/publish-platform.yml` at that commit and the digest checks in `attest-darwin`. A compromised build could supply both altered bytes and a matching digest.

To rehearse, run `publish-platform.yml` directly with `dry_run=true` and an unused version for both `version` and `omo_ai_version`. This runs signing, notarization, attestation and smoke checks without publishing npm packages or creating a release. Download the workflow artifacts and verify each program with the command above.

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

1. `gate-reuse` admits it: the actor and triggering actor hold admin or maintain, the reason and incident are set, the base tag (default: npm `latest` of `omo-ai`) is published, and every PR is merged into `dev` with its merge commit on `dev`. It refuses `source_sha`, `lazycodex_only` and operator darwin artifacts alongside. `pin-ci` and the CI wait do not run.
2. `prepare-release-state` builds the source on `hotfix/v<version>`: the base tag, each merge commit cherry-picked in merge order (`-m 1`), and the release tooling (`publish.yml`, `publish-platform.yml`, `installer-mirror.yml`, `.github/scripts/`, `script/release-*`) from the dispatch commit, all through `script/release-emergency.mjs`. A conflict only in files the stamp regenerates (committed bundles, lockfiles) takes the pick's side; the stamp rebuilds them. The workflow's own stamp procedure stamps it, gitleaks scans `base..HEAD`, and the stamp is pushed. No release-state PR is opened and nothing waits for `dev` before the publish.
3. The tagged child repeats the admission and proves its tree is exactly the base, the picks, the release tooling and a release stamp (`release-emergency.mjs check-delta`). Then `publish-platform` (builds, per-platform smoke, signing and notarization), `publish-main`, `publish-wrapper`, the GitHub release, `registry-wait`, `post-publish-verify` and the installer mirror run as for every release.
4. After the release, without gating it: `land-release-state` wakes the same reconciler as a pinned release (it checks the original picks on `dev`), and `emergency-verify` runs the full `ci.yml` matrix on `hotfix/v<version>`. Either one files an issue when it fails.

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

- `prepare-release-state` reuses the stamp an earlier attempt published, through its `refs/tags/v${VERSION}` tag or its `release/v${VERSION}` (or `hotfix/v${VERSION}`) branch, while the pin is that stamp's first parent; any other holder of the name refuses, and the fix is an unused version. The stamp step (`script/stamp-release-changelog.ts`) assembles every `changes/unreleased/<pr>.md` fragment into the released CHANGELOG section and deletes the consumed fragments in the same release commit (#9961).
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

- Do not `gh run rerun` the pin's own `ci.yml` run (the `release-ci/<sha>-<run>-<attempt>` run): the gate accepts only a run triggered by `github-actions[bot]`, and a rerun records the maintainer. Dispatch `publish.yml` again instead; it reuses a finished green release-ci run for the same pin or starts a new one (#16474).
- If the tagged child fails because a `dev` push run it needs was cancelled by the `dev` concurrency group, rerun that cancelled push run, then `gh run rerun --failed` the child (#16474).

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
