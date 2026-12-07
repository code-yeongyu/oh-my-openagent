# shellcheck shell=bash
# The release stamp's write procedure, shared by publish.yml's prepare-release-state generation steps: the stamp on the
# release source ("Prepare release state (generation)") and the landing of a pinned stamp on the current base (#15513).
# Both load it from the DISPATCH commit (git show "$GITHUB_SHA:..."), never from the tree being stamped, so a historical
# pin cannot change what a stamp writes. Repo-controlled generation runs here: callers keep every credential out of
# the environment. Inputs: VERSION and OMO_AI_VERSION; run from the repository root.

install_release_dependencies() {
  bun install --frozen-lockfile --ignore-scripts
}

# Writes the release versions into every manifest a release stamps, refreshes both lockfiles, and stages the Native
# generated files that embed a version. Current sources build Senpi and Codex artifacts for packaging; a pre-policy
# source refreshes its already tracked copies for its tagged workflow and CI. The landing removes those legacy outputs
# when the current base no longer tracks them. The release notes are assembled by the source stamp.
apply_release_stamp() {
  local previous_root previous_native lock_helper policy_helper stamp_base
  previous_root="$(jq -r .version package.json)"
  previous_native="$(jq -r .version packages/omo-native/package.json)"
  jq --arg v "$VERSION" '.version = $v' package.json > tmp.json && mv tmp.json package.json
  jq --arg v "$OMO_AI_VERSION" '.version = $v' packages/omo-native/package.json > tmp.json && mv tmp.json packages/omo-native/package.json

  local platform package_dir
  for platform in darwin-arm64 darwin-x64 darwin-x64-baseline linux-x64 linux-x64-baseline linux-arm64 linux-x64-musl linux-x64-musl-baseline linux-arm64-musl windows-x64 windows-x64-baseline windows-arm64; do
    package_dir="packages/oh-my-opencode-${platform}"
    jq --arg v "$VERSION" '.version = $v' "${package_dir}/package.json" > tmp.json
    mv tmp.json "${package_dir}/package.json"
  done

  jq --arg v "$VERSION" '.optionalDependencies = (.optionalDependencies | to_entries | map(.value = $v) | from_entries)' package.json > tmp.json && mv tmp.json package.json
  # The oh-my-openagent wrapper pins its payload exactly, so both move to the release version together.
  jq --arg v "$VERSION" '.version = $v | .dependencies["oh-my-opencode"] = $v' packages/oh-my-openagent-wrapper/package.json > tmp.json && mv tmp.json packages/oh-my-openagent-wrapper/package.json

  node packages/omo-codex/plugin/scripts/sync-version.mjs
  jq --arg v "$VERSION" '.version = $v' packages/omo-senpi/package.json > tmp.json && mv tmp.json packages/omo-senpi/package.json
  node packages/omo-senpi/plugin/scripts/sync-version.mjs
  node packages/omo-codex/plugin/scripts/sync-hook-status-messages.mjs
  npm --prefix packages/omo-codex/plugin install --package-lock-only --ignore-scripts --no-audit --fund=false
  # bun.lock moves by text only (release-state-paths.mjs stampedLock, the dispatch commit's): `bun install --lockfile-only`
  # re-resolves, and a lock refreshed after the previous release was on npm then loses that release's own platform
  # entries in a way the stamp check cannot tell from any other change (5.1.91). --check-stamp accepts exactly this text.
  lock_helper="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-stamp-lock.XXXXXXXXXX")"
  lock_helper="$(cd "$lock_helper" && pwd -P)/release-state-paths.mjs"
  git show "${GITHUB_SHA:-HEAD}:script/release-state-paths.mjs" > "$lock_helper"
  policy_helper="$(dirname "$lock_helper")/regenerable-dev-artifacts.mjs"
  git show "${GITHUB_SHA:-HEAD}:script/regenerable-dev-artifacts.mjs" > "$policy_helper"
  node "$lock_helper" --stamp-lock "$previous_root" "$VERSION" "$previous_native" "$OMO_AI_VERSION" < bun.lock > bun.lock.stamped
  mv bun.lock.stamped bun.lock

  # Pins predating the path policy retain generated files that their tagged workflow and CI still inspect. Rebuild and
  # stage those bytes for the pinned release only; the landing selector removes them when the current base deleted them.
  stamp_base="${RELEASE_STATE_BASE_SHA:-HEAD}"
  if ! git cat-file -e "${stamp_base}:script/regenerable-dev-artifacts.mjs" 2>/dev/null &&
    ! node "$policy_helper" >/dev/null 2>&1; then
    echo "Legacy release base ${stamp_base}: rebuilding tracked Senpi and Codex outputs for the release tag."
    node packages/omo-senpi/plugin/scripts/build-extension.mjs
    bun run build:codex-install
    git add -f packages/omo-senpi/plugin/extensions
    git add -u packages/omo-senpi/plugin/runtime
    git add packages/omo-codex/scripts/install-dist/install-local.mjs
  fi
  rm -rf "$(dirname "$lock_helper")"

  # The committed service-auth bundle inlines packages/omo-native/package.json's version;
  # rebuild it too or script/build-service-auth.test.ts rejects the release commit as stale (#12046).
  bun script/build-service-auth.ts
  # The committed Remote SDK bundle embeds the same version; rebuild it too or verify-exact-pinned-stamp's
  # `build-remote-sdk.ts --check` rejects the stamp as stale (v5.1.85 publish run 46141759988).
  bun script/build-remote-sdk.ts

  git add package.json packages/omo-native/package.json packages/oh-my-opencode-*/package.json packages/oh-my-openagent-wrapper/package.json packages/omo-senpi/package.json packages/omo-senpi/plugin/package.json packages/omo-codex/package.json packages/omo-codex/plugin/package.json packages/omo-codex/plugin/package-lock.json packages/omo-codex/plugin/.codex-plugin/plugin.json packages/omo-codex/plugin/components/*/package.json packages/omo-codex/plugin/hooks/*.json packages/omo-codex/plugin/components/*/hooks/hooks.json bun.lock
  git add -u packages/omo-native/bin/lib
}
