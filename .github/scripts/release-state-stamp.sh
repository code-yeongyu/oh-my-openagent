# shellcheck shell=bash
# The release stamp's write procedure, shared by publish.yml's prepare-release-state generation steps: the stamp on the
# release source ("Prepare release state (generation)") and the landing of a pinned stamp on the current base (#15513).
# Both load it from the DISPATCH commit (git show "$GITHUB_SHA:..."), never from the tree being stamped, so a historical
# pin cannot change what a stamp writes. Repo-controlled generation runs here: callers keep every credential out of
# the environment. Inputs: VERSION and OMO_AI_VERSION; run from the repository root.

install_release_dependencies() {
  bun install --frozen-lockfile --ignore-scripts
}

# Writes the release versions into every manifest a release stamps, refreshes both lockfiles, and stages exactly those
# files; no generated output is tracked (#13192). The release notes are not written here: only the stamp
# on the release source assembles them.
apply_release_stamp() {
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
  bun install --lockfile-only

  # Generated outputs are not tracked (#13192): publish-main and publish-platform build them from the stamped sources
  # before they pack, so the stamp rebuilds and stages none of them.
  git add package.json packages/omo-native/package.json packages/oh-my-opencode-*/package.json packages/oh-my-openagent-wrapper/package.json packages/omo-senpi/package.json packages/omo-senpi/plugin/package.json packages/omo-codex/package.json packages/omo-codex/plugin/package.json packages/omo-codex/plugin/package-lock.json packages/omo-codex/plugin/.codex-plugin/plugin.json packages/omo-codex/plugin/components/*/package.json packages/omo-codex/plugin/hooks/*.json packages/omo-codex/plugin/components/*/hooks/hooks.json bun.lock
}
