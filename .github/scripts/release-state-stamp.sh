# shellcheck shell=bash
# The release stamp's write procedure, shared by publish.yml's prepare-release-state generation steps: the stamp on the
# release source ("Prepare release state (generation)") and the landing of a pinned stamp on the current base (#15513).
# Both load it from the DISPATCH commit (git show "$GITHUB_SHA:..."), never from the tree being stamped, so a historical
# pin cannot change what a stamp writes. Repo-controlled generation runs here: callers keep every credential out of
# the environment. Inputs: VERSION and OMO_AI_VERSION; run from the repository root.

install_release_dependencies() {
  bun install --frozen-lockfile --ignore-scripts
}

# Stage release outputs from the checkout being stamped. For emergency releases, the policy basis is the original tag:
# the prepared source already carries current release tooling even if its tracked bundles still belong to the old policy.
stage_release_outputs() {
  local stamp_base="${RELEASE_STATE_BASE_SHA:-HEAD}"
  # These Native bundles embed the omo-ai version.
  bun script/build-service-auth.ts
  bun script/build-remote-sdk.ts
  git add -u packages/omo-native/bin/lib

  # Only the release writes the committed config schemas (#13256). Older pins have a dist-only generator.
  if git cat-file -e "${stamp_base}:script/release-written-schemas.ts" 2>/dev/null; then
    bun script/build-schema.ts assets
    git add assets/omo.schema.json assets/oh-my-opencode.schema.json
  fi

  # Migrated sources build Senpi and Codex artifacts for packaging, never as release-state changes.
  if ! git cat-file -e "${stamp_base}:script/regenerable-dev-artifacts.mjs" 2>/dev/null; then
    echo "Legacy release base ${stamp_base}: rebuilding tracked Senpi and Codex outputs for the release tag."
    node packages/omo-senpi/plugin/scripts/build-extension.mjs
    bun run build:codex-install
    git add -f packages/omo-senpi/plugin/extensions
    git add -u packages/omo-senpi/plugin/runtime
    # A version bump renames SDK chunks. Stage both sides before tracing: its extension check requires the new index.
    if git cat-file -e "${stamp_base}:packages/omo-senpi/plugin/runtime/omo-sdk/stamp.json" 2>/dev/null; then
      git add packages/omo-senpi/plugin/runtime/omo-sdk
    fi
    git add packages/omo-codex/scripts/install-dist/install-local.mjs
    if git cat-file -e "${stamp_base}:packages/omo-senpi/bundle-inputs.json" 2>/dev/null; then
      node packages/omo-senpi/plugin/scripts/bundle-inputs.mjs
      git add packages/omo-senpi/bundle-inputs.json
    fi
  fi
}

# Stamp manifests and generated release outputs. The source stamp assembles the release notes separately.
apply_release_stamp() {
  local previous_root previous_native lock_helper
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
  node "$lock_helper" --stamp-lock "$previous_root" "$VERSION" "$previous_native" "$OMO_AI_VERSION" < bun.lock > bun.lock.stamped
  mv bun.lock.stamped bun.lock
  rm -rf "$(dirname "$lock_helper")"

  git add package.json packages/omo-native/package.json packages/oh-my-opencode-*/package.json packages/oh-my-openagent-wrapper/package.json packages/omo-senpi/package.json packages/omo-senpi/plugin/package.json packages/omo-codex/package.json packages/omo-codex/plugin/package.json packages/omo-codex/plugin/package-lock.json packages/omo-codex/plugin/.codex-plugin/plugin.json packages/omo-codex/plugin/components/*/package.json packages/omo-codex/plugin/hooks/*.json packages/omo-codex/plugin/components/*/hooks/hooks.json bun.lock
  stage_release_outputs
}
